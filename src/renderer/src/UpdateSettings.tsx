import { useEffect, useRef, useState } from 'react'
import type { UpdateAPI, UpdateScenario, UpdateSnapshot, UpdateState } from '../../shared/contracts/updates'

const stateLabels: Record<UpdateState, string> = {
  idle: 'Idle', checking: 'Checking', available: 'Update available', 'up-to-date': 'Up to date',
  downloading: 'Downloading', downloaded: 'Downloaded', ready: 'Ready to install', error: 'Error',
  unsupported: 'Manual updates', disabled: 'Disabled',
}

export function UpdateSettings({ api }: { api?: UpdateAPI }) {
  const [snapshot, setSnapshot] = useState<UpdateSnapshot | null>(null)
  const [scenario, setScenario] = useState<UpdateScenario>('available')
  const [busy, setBusy] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const [error, setError] = useState('')
  const [statusError, setStatusError] = useState('')
  const busyRef = useRef(false), cancellingRef = useRef(false), generation = useRef(0)
  useEffect(() => {
    const current = ++generation.current
    setSnapshot(null)
    if (!api) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const refresh = async () => {
      try {
        const value = await api.status()
        if (generation.current === current) { setSnapshot(value); setStatusError('') }
      } catch { if (generation.current === current) setStatusError('Update status unavailable. Retrying…') }
      finally { if (generation.current === current) timer = setTimeout(() => void refresh(), 250) }
    }
    void refresh()
    return () => { generation.current++; clearTimeout(timer) }
  }, [api])

  async function run(action: () => Promise<UpdateSnapshot>) {
    if (busyRef.current) return
    const current = generation.current
    busyRef.current = true; setBusy(true); setError('')
    try { const value = await action(); if (generation.current === current) setSnapshot(value) }
    catch (reason) { if (generation.current === current) setError(reason instanceof Error ? reason.message : 'Update operation failed') }
    finally { busyRef.current = false; if (generation.current === current) setBusy(false) }
  }

  async function cancel() {
    if (!api || cancellingRef.current) return
    const current = generation.current
    cancellingRef.current = true; setCancelling(true); setError('')
    try { const value = await api.cancelDownload(); if (generation.current === current) setSnapshot(value) }
    catch (reason) { if (generation.current === current) setError(reason instanceof Error ? reason.message : 'Could not cancel download') }
    finally { cancellingRef.current = false; if (generation.current === current) setCancelling(false) }
  }

  if (!api) return <section className="panel update-settings"><h1>Settings</h1><p>Application updates are unavailable in browser Simulator preview.</p></section>
  if (!snapshot) return <section className="panel update-settings" aria-label="Application updates"><h1>Settings</h1><p role="status">Loading update status…</p>{statusError && <p role="alert">{statusError}</p>}</section>
  const progress = Math.round(Math.max(0, Math.min(100, snapshot.progress)))
  const lastCheck = snapshot.lastCheck ? new Date(snapshot.lastCheck).toLocaleString() : 'Never'
  return <section className="panel update-settings" aria-label="Application updates">
    <header className="update-heading"><div><h1>Settings</h1><h2>Application updates</h2></div><span className="pill">{snapshot.simulated ? 'Simulation' : 'Application'}</span></header>
    <dl className="update-environment">
      <div><dt>Installed version</dt><dd>{snapshot.version}</dd></div>
      <div><dt>Operating system</dt><dd>{snapshot.platform}</dd></div>
      <div><dt>Architecture</dt><dd>{snapshot.arch}</dd></div>
      <div><dt>Available version</dt><dd>{snapshot.availableVersion || 'None detected'}</dd></div>
    </dl>
    <div className="update-status" role="status"><strong>{stateLabels[snapshot.state]}</strong><p>{snapshot.message}</p></div>
    <p className="update-last-check">Last successful check: {lastCheck}</p>
    {snapshot.simulated && <label className="update-scenario">Simulated scenario <select aria-label="Update simulation scenario" disabled={busy || cancelling} value={scenario} onChange={event => setScenario(event.target.value as UpdateScenario)}>
      <option value="none">No update</option><option value="available">Update available</option><option value="network-error">Network failure</option><option value="interrupted">Interrupted download</option><option value="verification-error">Verification failure</option>
    </select></label>}
    <label className="update-preference"><input type="checkbox" checked={snapshot.automaticChecks} disabled={busy || cancelling} onChange={event => void run(() => api.setAutomaticChecks(event.target.checked))}/> Automatically check on startup</label>
    <p className="update-hint">Downloads require your approval. Restarting requires a separate confirmation and an idle device session.</p>
    <div className="update-actions">
      <button className="button" disabled={busy || cancelling || !snapshot.canCheck} onClick={() => void run(() => api.check(snapshot.simulated ? scenario : undefined))}>Check for updates</button>
      <button className="button" disabled={busy || cancelling || !snapshot.canDownload} onClick={() => void run(() => api.download())}>Download update</button>
      <button className="button" disabled={cancelling || !snapshot.canCancel} onClick={() => void cancel()}>{cancelling ? 'Cancelling…' : 'Cancel download'}</button>
      <button className="button" disabled={busy || cancelling || !snapshot.canInstall} onClick={() => void run(() => api.install(true))}>Restart and install</button>
    </div>
    <div className="update-progress"><label htmlFor="update-progress">Download progress <span>{progress}%</span></label><progress id="update-progress" value={progress} max="100"/></div>
    {(error || statusError) && <p className="update-error" role="alert">{error || statusError}</p>}
    <div className="update-notes"><h3>Release notes</h3><pre>{snapshot.releaseNotes || 'No release notes available.'}</pre></div>
    <p className="update-hint">{snapshot.simulated ? 'Development simulation only. No application files are downloaded or installed.' : 'Use the official PortScope GitHub releases for manual updates. Production installation remains disabled until trusted, signed releases are configured.'}</p>
  </section>
}
