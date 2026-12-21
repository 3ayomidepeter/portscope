import { useEffect, useRef, useState } from 'react'
import type { FirmwareAPI, FirmwareSnapshot } from '../../../shared/contracts/firmware'

/** Main publishes actual transfer progress. No renderer timers or synthetic replies. */
export function useFirmware(api?: FirmwareAPI) {
  const [snapshot, setSnapshot] = useState<FirmwareSnapshot>()
  const [busy, setBusy] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const [error, setError] = useState('')
  const revision = useRef(-1), generation = useRef(0), pending = useRef(false), cancellingRef = useRef(false)
  function receive(value: FirmwareSnapshot) {
    if (value.revision < revision.current) return
    revision.current = value.revision
    setSnapshot({ ...value, events: value.events.slice(-100) })
  }
  useEffect(() => {
    const current = ++generation.current
    revision.current = -1; pending.current = false; cancellingRef.current = false
    setSnapshot(undefined); setBusy(false); setCancelling(false); setError('')
    if (!api) return () => { generation.current++ }
    const update = (value: FirmwareSnapshot) => { if (generation.current === current) receive(value) }
    const unsubscribe = api.onState(update)
    void api.status().then(update).catch(reason => {
      if (generation.current === current) setError(reason instanceof Error ? reason.message : 'Firmware status unavailable.')
    })
    return () => { generation.current++; unsubscribe() }
  }, [api])

  async function run(action: () => Promise<FirmwareSnapshot>) {
    if (pending.current || cancellingRef.current) return
    const current = generation.current
    pending.current = true; setBusy(true); setError('')
    try { const value = await action(); if (generation.current === current) receive(value) }
    catch (reason) { if (generation.current === current) setError(reason instanceof Error ? reason.message : 'Firmware operation failed.') }
    finally { if (generation.current === current) { pending.current = false; setBusy(false) } }
  }
  async function cancel() {
    if (!api || cancellingRef.current) return
    const current = generation.current
    cancellingRef.current = true; setCancelling(true); setError('')
    try { const value = await api.cancel(); if (generation.current === current) receive(value) }
    catch (reason) { if (generation.current === current) setError(reason instanceof Error ? reason.message : 'Firmware cancellation failed.') }
    finally { if (generation.current === current) { cancellingRef.current = false; setCancelling(false) } }
  }
  return {
    snapshot, busy, cancelling, error,
    selectPackage: () => api ? run(() => api.selectPackage()) : Promise.resolve(),
    start: (chunkSize: number) => api ? run(() => api.start({ chunkSize })) : Promise.resolve(),
    resume: () => api ? run(() => api.resume()) : Promise.resolve(),
    cancel,
  }
}
