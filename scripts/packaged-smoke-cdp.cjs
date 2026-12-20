// Test-driver CDP requests only; this module is never part of the application.
function createCdpClient(socket, { timeoutMs = 30000, onEvent = () => {} } = {}) {
  let id = 0
  return (method, params = {}) => new Promise((resolve, reject) => {
    const request = ++id, started = Date.now()
    let settled = false, timer
    const finish = (error, result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.removeEventListener('message', onMessage)
      socket.removeEventListener('close', onClose)
      socket.removeEventListener('error', onError)
      onEvent(error ? 'cdp-call-failed' : 'cdp-call-complete', { method, request, durationMs: Date.now() - started, ...(error ? { error: error.message } : {}) })
      if (error) reject(error)
      else resolve(result)
    }
    const onMessage = event => {
      let message
      try { message = JSON.parse(event.data) } catch (error) { finish(Error(`Invalid CDP response for ${method}: ${error.message}`)); return }
      if (message.id !== request) return
      finish(message.error ? Error(message.error.message) : undefined, message.result)
    }
    const onClose = event => finish(Error(`CDP connection closed during ${method} (code ${event.code}; clean ${event.wasClean}; reason ${String(event.reason || '').slice(0, 160)})`))
    const onError = event => finish(Error(`CDP connection error during ${method}: ${String(event.message || event.error?.message || 'socket error').slice(0, 160)}`))
    timer = setTimeout(() => finish(Error(`CDP timeout: ${method}`)), timeoutMs)
    socket.addEventListener('message', onMessage)
    socket.addEventListener('close', onClose)
    socket.addEventListener('error', onError)
    onEvent('cdp-call-start', { method, request })
    try { socket.send(JSON.stringify({ id: request, method, params })) } catch (error) { finish(error) }
  })
}

module.exports = { createCdpClient }
