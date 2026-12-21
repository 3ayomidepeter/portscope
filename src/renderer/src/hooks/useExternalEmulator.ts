import { useEffect, useRef, useState } from 'react'
import type { ExternalEmulatorAPI, ExternalEmulatorSnapshot } from '../../../shared/contracts/emulator'

export const emulatorStateLabels = { disconnected: 'Disconnected', connecting: 'Connecting', connected: 'Connected', disconnecting: 'Disconnecting', lost: 'Connection lost', error: 'Error' }
type Log = (category: 'info' | 'transmitted' | 'received' | 'error', message: string, prefix?: string) => void
const initial: ExternalEmulatorSnapshot = { revision: -1, state: 'disconnected', port: 8765, version: '—', txBytes: 0, rxBytes: 0 }

/** Independent UI state for the main-owned TCP session; no browser transport fallback. */
export function useExternalEmulator(api: ExternalEmulatorAPI | undefined, log: Log) {
  const [snapshot, setSnapshot] = useState(initial)
  const [port, setPort] = useState('8765')
  const [busy, setBusy] = useState(false)
  const [localError, setLocalError] = useState('')
  const [elapsed, setElapsed] = useState(0)
  const latest = useRef(initial), mounted = useRef(false), generation = useRef(0), operation = useRef<string | null>(null), logger = useRef(log)
  logger.current = log
  const validPort = /^\d{1,5}$/.test(port) && Number(port) >= 1 && Number(port) <= 65535
  function receive(next: ExternalEmulatorSnapshot) {
    if (!mounted.current || next.revision <= latest.current.revision) return
    const previous = latest.current
    latest.current = next; setSnapshot(next)
    if (previous.revision < 0) { setPort(String(next.port)); return }
    if (next.state !== previous.state) logger.current(next.state === 'lost' || next.state === 'error' ? 'error' : 'info', next.error || emulatorStateLabels[next.state], 'Python TCP · ')
  }
  useEffect(() => {
    mounted.current = true
    if (!api) return () => { mounted.current = false; generation.current++ }
    // Register first: the initial IPC response must not overwrite a newer event.
    const unsubscribe = api.onState(receive)
    void api.status().then(receive).catch(() => { if (mounted.current) setLocalError('Unable to read the external emulator status.') })
    return () => { mounted.current = false; generation.current++; unsubscribe() }
  }, [api])
  useEffect(() => {
    if (snapshot.state !== 'connected' || !snapshot.connectedAt) { setElapsed(0); return }
    const update = () => setElapsed(Math.max(0, Math.floor((Date.now() - Date.parse(snapshot.connectedAt!)) / 1000)))
    update(); const timer = setInterval(update, 1000)
    return () => clearInterval(timer)
  }, [snapshot.state, snapshot.connectedAt])
  async function run(kind: 'connect' | 'disconnect' | 'command', input?: string) {
    if (!api || !mounted.current) return
    if (kind !== 'disconnect' && operation.current) return
    if (kind === 'connect' && (!validPort || ['connected', 'connecting', 'disconnecting'].includes(latest.current.state))) return
    if (kind === 'disconnect' && (operation.current === 'disconnect' || ['disconnected', 'disconnecting'].includes(latest.current.state) && operation.current !== 'connect')) return
    if (kind === 'command' && (latest.current.state !== 'connected' || !input || input.length > 512 || /[\r\n\0]/.test(input))) return
    const token = ++generation.current
    operation.current = kind; setBusy(true); setLocalError('')
    if (kind === 'command') logger.current('transmitted', input!, 'Python TCP · ')
    try {
      if (kind === 'command') {
        const result = await api.command(input!)
        if (mounted.current && generation.current === token) { receive(result.snapshot); logger.current('received', result.reply, 'Python TCP · ') }
      } else {
        const result = await (kind === 'connect' ? api.connect({ port: Number(port), timeoutMs: 2000 }) : api.disconnect())
        if (mounted.current && generation.current === token) receive(result)
      }
    } catch (error) {
      if (mounted.current && generation.current === token) {
        const message = error instanceof Error ? error.message : 'External emulator request failed.'
        setLocalError(message); logger.current('error', message, 'Python TCP · ')
        try { const current = await api.status(); if (generation.current === token) receive(current) } catch { /* Preserve last observed state; the request error remains visible. */ }
      }
    } finally { if (mounted.current && generation.current === token) { operation.current = null; setBusy(false) } }
  }
  return { snapshot, port, setPort, validPort, busy, available: Boolean(api), elapsed, error: localError || snapshot.error, connect: () => run('connect'), disconnect: () => run('disconnect'), command: (input: string) => run('command', input) }
}
