import { useCallback, useRef, useState } from 'react'

// Runs one button action at a time. `busy` holds the key of the action in flight (null when idle),
// so the clicked button can show a spinner and the others can be disabled until it finishes.
// Clicks that arrive while an action is running are ignored, which stops double submits.
export default function useAction() {
  const [busy, setBusy] = useState<string | null>(null)
  const running = useRef(false)

  const run = useCallback(async (key: string, action: () => unknown) => {
    if (running.current) return
    running.current = true
    setBusy(key)
    try {
      await action()
    } finally {
      running.current = false
      setBusy(null)
    }
  }, [])

  return { busy, run }
}
