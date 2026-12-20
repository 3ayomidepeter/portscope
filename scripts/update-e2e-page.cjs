// Test-harness page loading only. No Electron import, flags or production policy changes.
const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

async function loadLocalPage(window, file, label, { timeoutMs = 20000, processEvents } = {}) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 20000) throw Error('Page load budget must be between 1 and 20000 milliseconds')
  const resolved = path.resolve(file)
  const stat = fs.lstatSync(resolved)
  if (!stat.isFile()) throw Error(`Expected a regular local HTML file: ${resolved}`)
  const canonical = fs.realpathSync(resolved)
  const url = pathToFileURL(canonical).href
  const contents = window.webContents
  const diagnostics = { label, file: canonical, url, size: stat.size, timeoutMs, events: [] }
  const record = (event, detail = '') => {
    diagnostics.events.push({ event, detail: String(detail).slice(0, 1000), time: new Date().toISOString() })
    if (diagnostics.events.length > 20) diagnostics.events.shift()
  }
  const currentURL = () => { try { return contents.isDestroyed() ? '(destroyed)' : contents.getURL() } catch { return '(unavailable)' } }
  const recordProcessState = phase => {
    try {
      record('process-state', JSON.stringify({
        phase, visible: window.isVisible?.(), focused: window.isFocused?.(),
        rendererPid: contents.isDestroyed() ? undefined : contents.getOSProcessId?.(),
        loadingMainFrame: contents.isDestroyed() ? undefined : contents.isLoadingMainFrame?.(),
        processes: processEvents?.getAppMetrics?.().slice(0, 8).map(({ pid, type, cpu, memory }) => ({
          pid, type, percentCPUUsage: cpu?.percentCPUUsage, workingSetSize: memory?.workingSetSize,
        })),
      }))
    } catch (error) { record('process-state', `${phase}: ${error.message}`) }
  }
  record('preflight', `Regular file, ${stat.size} bytes; canonical URL ${url}`)
  recordProcessState('before-load')
  await new Promise((resolve, reject) => {
    let settled = false
    let timer
    const listeners = []
    const listen = (emitter, event, listener) => { emitter.on(event, listener); listeners.push([emitter, event, listener]) }
    const finish = error => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      for (const [emitter, event, listener] of listeners) emitter.removeListener(event, listener)
      recordProcessState(error ? 'load-failed' : 'load-complete')
      record(error ? 'failed' : 'loaded', currentURL())
      if (error) {
        // Abort this failed navigation, without retrying or weakening its sandbox.
        try { if (!contents.isDestroyed()) contents.stop() } catch { /* diagnostics retain the original load error */ }
        const failure = new Error(`${label}: ${error.message}; expected ${url}; regular file ${stat.size} bytes; last events: ${diagnostics.events.slice(-5).map(item => `${item.event}: ${item.detail}`).join(' | ')}`, { cause: error })
        failure.diagnostics = diagnostics
        reject(failure)
      } else resolve()
    }
    listen(contents, 'did-start-loading', () => { record('did-start-loading', currentURL()); recordProcessState('did-start-loading') })
    listen(contents, 'dom-ready', () => record('dom-ready', currentURL()))
    listen(contents, 'did-finish-load', () => record('did-finish-load', currentURL()))
    listen(contents, 'did-stop-loading', () => record('did-stop-loading', currentURL()))
    listen(contents, 'did-fail-load', (_event, code, description, validatedURL, mainFrame) => {
      record('did-fail-load', JSON.stringify({ code, description, validatedURL, mainFrame }))
      if (mainFrame) finish(Error(`Navigation failed (${code}): ${description}`))
    })
    listen(contents, 'render-process-gone', (_event, details) => { record('render-process-gone', JSON.stringify(details)); finish(Error(`Renderer exited: ${details?.reason || 'unknown'}`)) })
    listen(contents, 'preload-error', (_event, preload, error) => { record('preload-error', `${preload}: ${error?.message || error}`); finish(Error('Preload failed')) })
    listen(contents, 'destroyed', () => finish(Error('WebContents was destroyed during loading')))
    listen(contents, 'console-message', (eventOrDetails, levelOrDetails, message, line, source) => {
      // Current Electron passes details first; older versions used event + positions.
      const details = eventOrDetails && typeof eventOrDetails === 'object' && typeof eventOrDetails.message === 'string'
        ? eventOrDetails
        : levelOrDetails && typeof levelOrDetails === 'object' ? levelOrDetails : undefined
      record('console-message', details
        ? JSON.stringify({ level: details.level, message: details.message, line: details.lineNumber, source: details.sourceId })
        : JSON.stringify({ level: levelOrDetails, message, line, source }))
    })
    if (processEvents) listen(processEvents, 'child-process-gone', (_event, details) => record('child-process-gone', JSON.stringify(details)))
    timer = setTimeout(() => finish(Error(`Page loading exceeded the explicit ${timeoutMs}ms load limit`)), timeoutMs)
    // Explicit conversion escapes Windows separators and reserved URL characters.
    // The origin remains file: and the BrowserWindow security settings stay intact.
    Promise.resolve().then(() => window.loadURL(url)).then(() => finish(), error => finish(error))
  })
  return diagnostics
}

module.exports = { loadLocalPage }
