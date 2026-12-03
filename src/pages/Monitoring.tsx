import { paymentMethods } from '../utils/paymentMethods'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button, DatePicker, Select } from 'antd'
import axios from 'axios'
import dayjs, { Dayjs } from 'dayjs'
import utc from 'dayjs/plugin/utc'
import MonitoringKpiCards from '../components/MonitoringKpiCards'
import VolumePerHourChart, { MetricStatus, TrafficSeries } from '../components/VolumePerHourChart'
import TrafficPerClient from '../components/TrafficPerClient'
import StatusBreakdown from '../components/StatusBreakdown'
import ClientPerformance from '../components/ClientPerformance'
import PaymentMethodPerformance from '../components/PaymentMethodPerformance'
import AlertMonitor from '../components/AlertMonitor'
import MonitoringTransactionList from '../components/MonitoringTransactionList'
import { useAuth } from '../provider/AuthProvider'
import { useMerchants } from '../context/MerchantContext'
import { fetchTodayLastSeen, overlayTrafficBuckets, type LiveTrxRow } from '../utils/liveTrafficFromTransactions'

dayjs.extend(utc)

const { RangePicker } = DatePicker
const { Option } = Select

// 60 s instead of 30 s to ease the load on the temporary legacy API server; can go back down after the AWS migration.
const REFRESH_MS = 60_000
// Backend guidance: only a today-only range is refreshed every minute; a range spanning more days is heavier
// to count, so it is refreshed every 5 minutes.
const REFRESH_MULTI_DAY_MS = 5 * 60_000
// A request the server never answers would hold the panels on "Loading" and block every later refresh,
// so each one gives up after this long; the panel keeps its last data and the next refresh retries.
const REQUEST_TIMEOUT_MS = 20_000
const LIVE_PAGE_SIZE = 500
const LIVE_MAX_PAGES = 6
// Re-read slightly behind the newest row seen, for rows committed late; duplicates are merged by u_id.
const LIVE_OVERLAP_MS = 15_000
// Raw rows kept for the failed-spike alerts (two 5-minute windows plus margin).
const LIVE_KEEP_MINUTES = 11
// Never rebuild more than this from raw transactions; beyond it the aggregate is shown as is.
const LIVE_MAX_GAP_MINUTES = 30
// Fine traffic: refetch only the recent tail each refresh, plus a periodic full resync
// so late status changes (pending -> success) in older buckets are picked up.
const FINE_BUCKET_MINUTES = 10
const FINE_TAIL_MINUTES = 30
const FINE_FULL_RESYNC_MS = 10 * 60_000
// Hourly traffic: yesterday never changes, so after the first full fetch only the recent hours are
// refetched, with a slower full resync.
const HOURLY_TAIL_HOURS = 2
const HOURLY_FULL_RESYNC_MS = 30 * 60_000

/** The aggregate only fills a bucket once it has closed: the open bucket starts here. */
function aggregateCoverageEnd(series: TrafficSeries[]): number | null {
  let last = -Infinity
  series.forEach((s) =>
    (s.data || []).forEach((p) => {
      const total = p.total ?? p.success + p.pending + p.failed
      if (total > 0) last = Math.max(last, dayjs(p.timestamp).valueOf())
    }),
  )
  return Number.isFinite(last) ? last + FINE_BUCKET_MINUTES * 60_000 : null
}

type KpiCounts = { total: number; success: number; pending: number; waiting: number; failed: number }

const seriesKey = (s: TrafficSeries) => `${s.client_uid || ''}::${s.merchant_name || ''}::${s.payment_method || ''}`

/** Replace every cached point at/after `from` with the freshly fetched tail. */
function mergeTrafficTail(cached: TrafficSeries[], tail: TrafficSeries[], from: Dayjs): TrafficSeries[] {
  const fromMs = from.valueOf()
  const merged = cached.map((s) => ({
    ...s,
    data: (s.data || []).filter((p) => dayjs(p.timestamp).valueOf() < fromMs),
  }))
  const slots = new Map<string, number[]>()
  merged.forEach((s, i) => {
    const key = seriesKey(s)
    slots.set(key, [...(slots.get(key) || []), i])
  })
  tail.forEach((s) => {
    const index = slots.get(seriesKey(s))?.shift()
    if (index === undefined) merged.push({ ...s, data: [...(s.data || [])] })
    else merged[index] = { ...merged[index], data: [...merged[index].data, ...(s.data || [])] }
  })
  return merged
}

type Filters = {
  dateRange: [Dayjs, Dayjs] | null
  merchant: string
  status: MetricStatus
  paymentMethod: string
}

const emptyFilters: Filters = {
  dateRange: null,
  merchant: '',
  status: '',
  paymentMethod: '',
}

export default function Monitoring() {
  const { token, apiUrl } = useAuth()
  const { merchants, error: merchantsError } = useMerchants()

  const [draft, setDraft] = useState<Filters>(emptyFilters)
  const [applied, setApplied] = useState<Filters>(emptyFilters)

  const [series, setSeries] = useState<TrafficSeries[]>([])
  const [alertSeries, setAlertSeries] = useState<TrafficSeries[]>([])
  const [activity, setActivity] = useState<Record<string, number>>({})
  const [todayCounts, setTodayCounts] = useState<Record<string, number>>({})
  const [failedRows, setFailedRows] = useState<
    Array<{ payment_method?: string; created_at?: string; status_code?: number }> | null
  >(null)
  const [kpi, setKpi] = useState({ total: 0, success: 0, pending: 0, waiting: 0, failed: 0 })
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [trafficTimedOut, setTrafficTimedOut] = useState(false)
  const [refreshKey, setRefreshKey] = useState(0)
  const [referenceNow, setReferenceNow] = useState<Dayjs>(() => dayjs())
  const trxWrapRef = useRef<HTMLDivElement>(null)
  const [trxHeight, setTrxHeight] = useState<number | null>(null)
  const loadGenRef = useRef(0)
  const loadingRef = useRef(false)
  const kpiScopeRef = useRef('')
  const kpiInFlightRef = useRef<string | null>(null)
  const fineCacheRef = useRef<{ scope: string; data: TrafficSeries[]; fullAt: number } | null>(null)
  const hourlyCacheRef = useRef<{ scope: string; data: TrafficSeries[]; fullAt: number } | null>(null)
  const lastLoadAtRef = useRef(0)
  // Raw transactions since the aggregate's last closed bucket, fetched incrementally.
  const liveRef = useRef<{
    scope: string
    rows: Map<string, LiveTrxRow>
    cursor: number
    validFrom: number
  } | null>(null)
  const liveInFlightRef = useRef(false)

  const withLiveOverlay = useCallback((base: TrafficSeries[], scope: string, now: Dayjs) => {
    const live = liveRef.current
    const coverageEnd = aggregateCoverageEnd(base)
    if (
      !live ||
      live.scope !== scope ||
      coverageEnd === null ||
      live.validFrom > coverageEnd ||
      coverageEnd < now.subtract(LIVE_MAX_GAP_MINUTES, 'minute').valueOf()
    )
      return base
    return overlayTrafficBuckets(base, Array.from(live.rows.values()), {
      from: coverageEnd,
      bucketMinutes: FINE_BUCKET_MINUTES,
    })
  }, [])

  useEffect(() => {
    const el = trxWrapRef.current
    if (!el) return

    const syncHeight = () => {
      const next = Math.round(el.getBoundingClientRect().height)
      setTrxHeight((prev) => (prev === next ? prev : next))
    }

    syncHeight()
    const ro = new ResizeObserver(syncHeight)
    ro.observe(el)
    return () => ro.disconnect()
  }, [refreshKey, applied])

  const load = useCallback(async () => {
    if (!token || !apiUrl || loadingRef.current) return
    loadingRef.current = true
    lastLoadAtRef.current = Date.now()
    const gen = ++loadGenRef.current

    let bgAuthHeaders: Record<string, string> | null = null
    let bgTrxDateParams: {
      start_date: string
      end_date: string
      app_id?: string
      payment_method?: string
      _ts: number
    } | null = null
    let bgFineData: TrafficSeries[] | null = null
    let bgLiveScope = ''
    let bgIsLiveRange = false

    try {
      setLoading(true)
      setError(null)

      const now = dayjs()

      const end =
        applied.dateRange?.[1] && !applied.dateRange[1].isSame(now, 'day')
          ? applied.dateRange[1].endOf('day')
          : now
      const start = applied.dateRange?.[0]
        ? applied.dateRange[0].startOf('day').subtract(1, 'day')
        : now.startOf('day').subtract(1, 'day')
      const dayStart = applied.dateRange?.[0]
        ? applied.dateRange[0].startOf('day')
        : now.startOf('day')

      const appIds = (() => {
        if (!applied.merchant) return ''
        const merchant = merchants.find((m) => m.client_name === applied.merchant)
        if (!merchant) return ''
        return merchant.apps.map((app) => app.appid).filter(Boolean).join(',')
      })()

      const authHeaders = {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      }

      const trxDateParams = {
        start_date: dayStart.utc().format('ddd, DD MMM YYYY HH:mm:ss [GMT]'),
        end_date: end.utc().format('ddd, DD MMM YYYY HH:mm:ss [GMT]'),
        app_id: appIds || undefined,
        payment_method: applied.paymentMethod || undefined,
        _ts: now.valueOf(),
      }
      bgIsLiveRange = !applied.dateRange?.[1] || applied.dateRange[1].isSame(now, 'day')
      // Past dates: compare the selected day against the day before it, not against today.
      setReferenceNow(bgIsLiveRange ? now : end)
      bgLiveScope = JSON.stringify([
        dayStart.format('YYYY-MM-DD'),
        appIds,
        applied.paymentMethod,
        applied.merchant,
      ])

      // KPI / Status: one status-count request per refresh, same filters as Transaction List.
      // A slow count is never discarded just because a newer refresh started (that left the cards stuck on
      // stale numbers), and a new one is only sent once the previous one for the same filters has finished.
      const kpiScope = JSON.stringify([
        dayStart.format('YYYY-MM-DD'),
        bgIsLiveRange ? 'live' : end.format('YYYY-MM-DD'),
        appIds,
        applied.paymentMethod,
      ])
      kpiScopeRef.current = kpiScope
      const kpiPromise =
        kpiInFlightRef.current === kpiScope
          ? Promise.resolve()
          : (() => {
              kpiInFlightRef.current = kpiScope
              return axios
                .get(`${apiUrl}/transactions/status-count`, {
                  headers: authHeaders,
                  timeout: REQUEST_TIMEOUT_MS,
                  params: trxDateParams,
                })
                .then((res) => {
                  if (kpiScopeRef.current !== kpiScope) return
                  const d = res.data?.data || {}
                  const success = Number(d.success) || 0
                  const pending = Number(d.pending) || 0
                  const waiting = Number(d.waiting) || 0
                  const failed = Number(d.failed) || 0
                  // Total stays the sum of the four shown statuses, as before ("other" is not counted).
                  const next: KpiCounts = { total: success + pending + waiting + failed, success, pending, waiting, failed }
                  setKpi(next)
                })
                .catch((e) => {
                  // Keep the last good numbers instead of dropping the cards to 0.
                  console.warn('KPI count fetch failed:', e)
                })
                .finally(() => {
                  if (kpiInFlightRef.current === kpiScope) kpiInFlightRef.current = null
                })
            })()

      const hourlyScope = JSON.stringify([start.format('YYYY-MM-DD'), end.format('YYYY-MM-DD')])
      const hourlyCache = hourlyCacheRef.current
      const hourlyTailStart = now.startOf('hour').subtract(HOURLY_TAIL_HOURS - 1, 'hour')
      const hourlyIncremental =
        bgIsLiveRange &&
        !!hourlyCache &&
        hourlyCache.scope === hourlyScope &&
        now.valueOf() - hourlyCache.fullAt < HOURLY_FULL_RESYNC_MS &&
        hourlyTailStart.isAfter(start)

      let trafficFailed = false
      const trafficPromise = axios
        .get(`${apiUrl}/traffic/monitoring/hourly`, {
          headers: authHeaders,
          timeout: REQUEST_TIMEOUT_MS,
          params: {
            start: (hourlyIncremental ? hourlyTailStart : start).format('YYYY-MM-DDTHH:mm:ssZ'),
            end: end.format('YYYY-MM-DDTHH:mm:ssZ'),
            _ts: now.valueOf(),
          },
        })
        .then((res) => {
          const fetched: TrafficSeries[] = res.data?.data || []
          const data =
            hourlyIncremental && hourlyCache ? mergeTrafficTail(hourlyCache.data, fetched, hourlyTailStart) : fetched
          hourlyCacheRef.current = {
            scope: hourlyScope,
            data,
            fullAt: hourlyIncremental && hourlyCache ? hourlyCache.fullAt : now.valueOf(),
          }
          return data
        })
        .catch((e) => {
          console.warn('Hourly traffic fetch failed, keeping last data:', e)
          trafficFailed = true
          return hourlyCache && hourlyCache.scope === hourlyScope ? hourlyCache.data : ([] as TrafficSeries[])
        })

      // Fine traffic for live volume / today charts (hourly often lags current hour).
      const fineScope = JSON.stringify([dayStart.format('YYYY-MM-DD'), end.format('YYYY-MM-DD')])
      const fineCache = fineCacheRef.current
      const fineTailStart = (() => {
        const t = now.subtract(FINE_TAIL_MINUTES, 'minute').startOf('minute')
        return t.subtract(t.minute() % FINE_BUCKET_MINUTES, 'minute')
      })()
      const fineIncremental =
        bgIsLiveRange &&
        !!fineCache &&
        fineCache.scope === fineScope &&
        now.valueOf() - fineCache.fullAt < FINE_FULL_RESYNC_MS &&
        fineTailStart.isAfter(dayStart)
      const fineStart = fineIncremental ? fineTailStart : dayStart

      const finePromise = axios
        .get(`${apiUrl}/traffic/monitoring`, {
          headers: authHeaders,
          timeout: REQUEST_TIMEOUT_MS,
          params: {
            start: fineStart.format('YYYY-MM-DDTHH:mm:ssZ'),
            end: end.format('YYYY-MM-DDTHH:mm:ssZ'),
            _ts: now.valueOf(),
          },
        })
        .then((res) => {
          const fetched: TrafficSeries[] = res.data?.data || []
          const data = fineIncremental && fineCache ? mergeTrafficTail(fineCache.data, fetched, fineTailStart) : fetched
          fineCacheRef.current = {
            scope: fineScope,
            data,
            fullAt: fineIncremental && fineCache ? fineCache.fullAt : now.valueOf(),
          }
          return data
        })
        .catch((e) => {
          console.warn('Fine traffic monitoring fetch failed, keeping last data:', e)
          trafficFailed = true
          return fineCache && fineCache.scope === fineScope ? fineCache.data : null
        })

      const [hourlyData, fineRes] = await Promise.all([trafficPromise, finePromise])

      if (gen !== loadGenRef.current) return
      setTrafficTimedOut(trafficFailed)

      const fineData: TrafficSeries[] = fineRes || hourlyData

      const nextToday: Record<string, number> = {}
      const todayStartMs = dayStart.valueOf()
      const endMs = end.valueOf()
      hourlyData.forEach((s) => {
        const key = `${s.merchant_name || s.client_uid || 'Unknown'}::${s.payment_method || '-'}`
        ;(s.data || []).forEach((p) => {
          const ts = dayjs(p.timestamp).valueOf()
          if (Number.isNaN(ts) || ts < todayStartMs || ts > endMs) return
          const total = (p.total ?? p.success + p.pending + p.failed) || 0
          if (total > 0) nextToday[key] = (nextToday[key] || 0) + total
        })
      })

      bgAuthHeaders = authHeaders
      bgTrxDateParams = trxDateParams
      // Only the fine aggregate (10-minute buckets) can be extended live; not the hourly fallback.
      bgFineData = fineRes ? fineData : null

      setSeries(hourlyData)
      setAlertSeries(bgIsLiveRange && fineRes ? withLiveOverlay(fineData, bgLiveScope, now) : fineData)
      setTodayCounts(nextToday)
      setReferenceNow(bgIsLiveRange ? dayjs() : end)
      setRefreshKey((k) => k + 1)

      void kpiPromise
    } catch (e) {
      if (gen !== loadGenRef.current) return
      console.error('Monitoring overview fetch error:', e)
      setError('Could not load the monitoring overview')
    } finally {
      if (gen === loadGenRef.current) setLoading(false)
      loadingRef.current = false
    }

    // Live tail — background, does not block card refresh. The traffic aggregate only fills a
    // 10-minute bucket after it closes, so the open bucket is rebuilt from raw transactions. Only rows
    // newer than the last fetch are requested (a few dozen per refresh instead of the whole window).
    if (!bgAuthHeaders || !bgTrxDateParams || !bgFineData || !bgIsLiveRange || liveInFlightRef.current) return
    liveInFlightRef.current = true
    try {
      const liveEnd = dayjs()
      const keepFrom = liveEnd.subtract(LIVE_KEEP_MINUTES, 'minute').valueOf()
      const coverageEnd = aggregateCoverageEnd(bgFineData)
      const rawFrom = Math.max(
        Math.min(coverageEnd ?? keepFrom, keepFrom),
        liveEnd.subtract(LIVE_MAX_GAP_MINUTES, 'minute').valueOf(),
      )

      let live = liveRef.current
      if (!live || live.scope !== bgLiveScope) {
        live = { scope: bgLiveScope, rows: new Map(), cursor: 0, validFrom: Infinity }
        liveRef.current = live
      }
      const since = live.cursor ? Math.max(live.cursor - LIVE_OVERLAP_MS, rawFrom) : rawFrom

      const { activity: nextActivity, rows: newRows, complete } = await fetchTodayLastSeen(
        apiUrl,
        bgAuthHeaders,
        {
          ...bgTrxDateParams,
          start_date: dayjs(since).utc().format('ddd, DD MMM YYYY HH:mm:ss [GMT]'),
          end_date: liveEnd.utc().format('ddd, DD MMM YYYY HH:mm:ss [GMT]'),
        },
        { maxPages: LIVE_MAX_PAGES, pageSize: LIVE_PAGE_SIZE },
      )
      if (liveRef.current !== live) return

      let oldestFetched = Infinity
      newRows.forEach((row, index) => {
        const ts = dayjs(row.created_at).valueOf()
        if (Number.isNaN(ts)) return
        oldestFetched = Math.min(oldestFetched, ts)
        live.cursor = Math.max(live.cursor, ts)
        const key = row.u_id || `${row.merchant_name || ''}:${row.payment_method || ''}:${row.created_at || ''}:${index}`
        live.rows.set(key, row)
      })
      // Incomplete = the window held more rows than we page through; only the newest part is known.
      live.validFrom = complete ? Math.min(live.validFrom, since) : oldestFetched
      const pruneBefore = Math.min(rawFrom, keepFrom)
      live.rows.forEach((row, key) => {
        if (dayjs(row.created_at).valueOf() < pruneBefore) live.rows.delete(key)
      })
      live.validFrom = Math.max(live.validFrom, pruneBefore)
      if (!complete) console.warn('Live tail: more new transactions than one refresh pages through; catching up')

      const liveRows = Array.from(live.rows.values())
      setFailedRows(liveRows.filter((row) => Number(row.status_code) === 1005))

      if (gen === loadGenRef.current) {
        setAlertSeries(withLiveOverlay(bgFineData, bgLiveScope, liveEnd))
        setReferenceNow(liveEnd)
      }
      setActivity((prev) => {
        const merged = { ...prev }
        Object.entries(nextActivity).forEach(([key, ts]) => {
          const p = merged[key]
          merged[key] = p ? Math.max(p, ts) : ts
        })
        return merged
      })
      setTodayCounts((prev) => {
        const merged = { ...prev }
        Object.keys(nextActivity).forEach((key) => {
          if (merged[key] == null) merged[key] = 1
        })
        return merged
      })
    } catch (activityErr) {
      console.warn('Live tail fetch failed (cards already live):', activityErr)
    } finally {
      liveInFlightRef.current = false
    }
  }, [apiUrl, token, applied.dateRange, applied.merchant, applied.paymentMethod, merchants, withLiveOverlay])

  const isLiveView = !applied.dateRange?.[1] || applied.dateRange[1].isSame(dayjs(), 'day')
  const isTodayOnly = isLiveView && (!applied.dateRange?.[0] || applied.dateRange[0].isSame(dayjs(), 'day'))
  const refreshMs = isTodayOnly ? REFRESH_MS : REFRESH_MULTI_DAY_MS

  useEffect(() => {
    if (document.visibilityState !== 'hidden') load()
    // A past day's data no longer changes, so only poll while viewing today.
    if (!isLiveView) return

    // A tab nobody is looking at (minimized, other tab, locked screen) doesn't poll; it catches up
    // immediately when it becomes visible again.
    const tick = () => {
      if (document.visibilityState === 'hidden') return
      load()
    }
    const onVisibility = () => {
      if (document.visibilityState === 'visible' && Date.now() - lastLoadAtRef.current > refreshMs / 2) load()
    }
    const id = window.setInterval(tick, refreshMs)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.clearInterval(id)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [load, isLiveView, refreshMs])

  const filteredSeries = useMemo(() => {
    return series.filter((s) => {
      if (applied.merchant && s.merchant_name !== applied.merchant) return false
      if (applied.paymentMethod && s.payment_method !== applied.paymentMethod) return false
      return true
    })
  }, [series, applied.merchant, applied.paymentMethod])

  const filteredFineSeries = useMemo(() => {
    return alertSeries.filter((s) => {
      if (applied.merchant && s.merchant_name !== applied.merchant) return false
      if (applied.paymentMethod && s.payment_method !== applied.paymentMethod) return false
      return true
    })
  }, [alertSeries, applied.merchant, applied.paymentMethod])

  const perfSeries = filteredFineSeries.length ? filteredFineSeries : filteredSeries

  const handleFilter = () => setApplied({ ...draft })
  const handleReset = () => {
    setDraft(emptyFilters)
    setApplied(emptyFilters)
  }

  const handleKpiStatus = (status: MetricStatus) => {
    const next = { ...draft, status }
    setDraft(next)
    setApplied(next)
  }

  return (
    <section className='mon-page'>
      <div className='mon-filter' role='search' aria-label='Monitoring filters'>
        <div className='mon-filter-field mon-filter-range'>
          <span className='mon-filter-label'>Date Range</span>
          <RangePicker
            value={draft.dateRange}
            onChange={(dates) => setDraft((prev) => ({ ...prev, dateRange: dates as [Dayjs, Dayjs] | null }))}
            style={{ width: '100%' }}
            allowClear
          />
        </div>
        <div className='mon-filter-field'>
          <span className='mon-filter-label'>Merchant</span>
          <Select
            showSearch
            allowClear
            placeholder='All merchants'
            value={draft.merchant || undefined}
            onChange={(value) => setDraft((prev) => ({ ...prev, merchant: value || '' }))}
            style={{ width: '100%' }}
            optionFilterProp='children'
            filterOption={(input, option: any) =>
              (option?.children?.toString() || '').toLowerCase().includes(input.toLowerCase())
            }
            loading={!merchants.length && !merchantsError}
          >
            {merchants.map((m) => (
              <Option key={m.u_id} value={m.client_name}>
                {m.client_name}
              </Option>
            ))}
          </Select>
        </div>
        <div className='mon-filter-field'>
          <span className='mon-filter-label'>Status</span>
          <Select
            allowClear
            placeholder='All statuses'
            value={draft.status || undefined}
            onChange={(value) => setDraft((prev) => ({ ...prev, status: (value || '') as MetricStatus }))}
            style={{ width: '100%' }}
          >
            <Option value='success'>Success</Option>
            <Option value='pending'>Pending</Option>
            <Option value='waiting'>Waiting</Option>
            <Option value='failed'>Failed</Option>
          </Select>
        </div>
        <div className='mon-filter-field'>
          <span className='mon-filter-label'>Payment Method</span>
          <Select
            showSearch
            allowClear
            placeholder='All methods'
            value={draft.paymentMethod || undefined}
            onChange={(value) => setDraft((prev) => ({ ...prev, paymentMethod: value || '' }))}
            style={{ width: '100%' }}
            optionFilterProp='children'
          >
            {paymentMethods
              .filter((pm) => pm.value)
              .map((pm) => (
                <Option key={pm.value} value={pm.value}>
                  {pm.name}
                </Option>
              ))}
          </Select>
        </div>
        <div className='mon-filter-actions'>
          <Button type='primary' onClick={handleFilter} loading={loading}>
            Filter
          </Button>
          <Button onClick={handleReset} disabled={loading}>
            Reset
          </Button>
        </div>
      </div>

      {error && <div className='mon-error'>{error}</div>}
      {trafficTimedOut && (
        <div className='mon-error'>
          The traffic server did not respond within {REQUEST_TIMEOUT_MS / 1000} seconds. The charts show the last data that loaded
          and retry automatically every {refreshMs >= 60_000 ? `${refreshMs / 60_000} minute${refreshMs === 60_000 ? "" : "s"}` : `${refreshMs / 1000} seconds`}.
        </div>
      )}

      <MonitoringKpiCards kpi={kpi} loading={loading} onSelectStatus={handleKpiStatus} activeStatus={applied.status} />

      <div className='mon-top-grid'>
        <VolumePerHourChart
          key={`vol-${refreshKey}`}
          series={filteredSeries}
          fineSeries={filteredFineSeries}
          loading={loading}
          status={applied.status}
          referenceNow={referenceNow}
        />
        <StatusBreakdown key={`status-${refreshKey}`} kpi={kpi} loading={loading} />
        <TrafficPerClient
          key={`tpc-${refreshKey}`}
          series={filteredSeries}
          fineSeries={filteredFineSeries}
          loading={loading}
          status={applied.status}
          referenceNow={referenceNow}
        />
      </div>

      <div className='mon-bottom-grid'>
        <div className='mon-bottom-trx' ref={trxWrapRef}>
          <MonitoringTransactionList
            dateRange={applied.dateRange}
            merchant={applied.merchant}
            status={applied.status}
            paymentMethod={applied.paymentMethod}
            merchants={merchants}
            refreshKey={refreshKey}
          />
        </div>
        <div
          className='mon-bottom-alert'
          style={trxHeight ? { height: trxHeight, maxHeight: trxHeight } : undefined}
        >
          <AlertMonitor
            activity={activity}
            todayCounts={todayCounts}
            failedRows={failedRows}
            loading={loading}
            referenceNow={isLiveView ? referenceNow : undefined}
          />
        </div>
      </div>

      <div className='mon-perf-grid' key={`perf-${refreshKey}`}>
        <ClientPerformance series={perfSeries} loading={loading} referenceNow={referenceNow} />
        <PaymentMethodPerformance series={perfSeries} loading={loading} referenceNow={referenceNow} />
      </div>
    </section>
  )
}
