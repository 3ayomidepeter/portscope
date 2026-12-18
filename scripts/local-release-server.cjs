// Test-only loopback server. This module is never included in application packages.
const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const yaml = require('js-yaml')

const scenarios = new Set(['good', 'equal', 'older', 'malformed', 'missing', 'corrupt', 'interrupted', 'slow'])

function createReleaseServer({ releaseDir, metadataName = 'latest.yml' }) {
  const root = fs.realpathSync(releaseDir)
  const readArtifact = name => {
    if (typeof name !== 'string' || !name || path.basename(name) !== name || /[/\\\0]/.test(name)) throw Error('Artifact name must be a basename')
    const file = path.join(root, name)
    if (!fs.lstatSync(file).isFile() || fs.realpathSync(file) !== file) throw Error('Only regular files from the isolated release directory are served')
    return file
  }
  const metadataFile = readArtifact(metadataName)
  const metadataText = fs.readFileSync(metadataFile, 'utf8')
  const metadata = yaml.load(metadataText)
  if (!metadata || typeof metadata.version !== 'string' || !Array.isArray(metadata.files) || !metadata.files.length) throw Error('Generated metadata must contain a version and files')
  const artifacts = new Map()
  for (const item of metadata.files) {
    if (!item || typeof item.url !== 'string' || typeof item.sha512 !== 'string') throw Error('Invalid generated artifact metadata')
    artifacts.set(item.url, readArtifact(item.url))
    if (fs.existsSync(path.join(root, `${item.url}.blockmap`))) artifacts.set(`${item.url}.blockmap`, readArtifact(`${item.url}.blockmap`))
  }
  const requests = []
  const connections = new Set()
  const server = http.createServer(async (request, response) => {
    const controller = new AbortController()
    response.on('close', () => controller.abort())
    try {
      const pathname = new URL(request.url, 'http://127.0.0.1').pathname
      const parts = pathname.split('/').filter(Boolean)
      const [scenario, encodedName] = parts
      const name = decodeURIComponent(encodedName || '')
      requests.push({ scenario, name, method: request.method })
      if (request.method !== 'GET' || parts.length !== 2 || !scenarios.has(scenario)) { response.writeHead(404).end('Not found'); return }
      response.setHeader('Cache-Control', 'no-store')
      if (name === metadataName) {
        if (scenario === 'missing') { response.writeHead(404).end('No release metadata'); return }
        let text = metadataText
        if (scenario === 'malformed') text = 'version: [unterminated YAML'
        else if (scenario === 'equal' || scenario === 'older') text = yaml.dump({ ...metadata, version: scenario === 'equal' ? '0.1.0' : '0.0.9' })
        response.writeHead(200, { 'Content-Type': 'application/yaml', 'Content-Length': Buffer.byteLength(text) }).end(text)
        return
      }
      const file = artifacts.get(name)
      if (!file) { response.writeHead(404).end('Not found'); return }
      // Revalidate before each request; do not follow replacement links.
      readArtifact(name)
      const stat = fs.statSync(file)
      response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': stat.size })
      let sent = 0
      const stream = fs.createReadStream(file, { highWaterMark: 256 * 1024, signal: controller.signal })
      for await (const chunk of stream) {
        if (scenario === 'corrupt' && sent === 0) chunk[0] ^= 0xff
        if (scenario === 'interrupted') {
          response.write(chunk.subarray(0, Math.min(chunk.length, 64 * 1024)))
          await delay(30, undefined, { signal: controller.signal })
          response.destroy()
          return
        }
        if (!response.write(chunk)) await new Promise((resolve, reject) => {
          const onDrain = () => { response.off('close', onClose); resolve() }
          const onClose = () => { response.off('drain', onDrain); reject(Error('Client disconnected')) }
          response.once('drain', onDrain)
          response.once('close', onClose)
        })
        sent += chunk.length
        if (scenario === 'slow') await delay(25, undefined, { signal: controller.signal })
      }
      response.end()
    } catch (error) {
      if (!controller.signal.aborted) response.destroy(error)
    }
  })
  server.on('connection', socket => { connections.add(socket); socket.on('close', () => connections.delete(socket)) })
  return {
    requests,
    metadata,
    async start() {
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
      const address = server.address()
      if (!address || typeof address === 'string' || address.address !== '127.0.0.1') throw Error('Release server must bind only to IPv4 loopback')
      return `http://127.0.0.1:${address.port}`
    },
    async close() {
      for (const socket of connections) socket.destroy()
      if (server.listening) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    },
  }
}

module.exports = { createReleaseServer }
if (require.main === module) {
  if (!process.argv[2]) throw Error('Usage: node scripts/local-release-server.cjs <isolated-release-directory> [metadata-name]')
  const server = createReleaseServer({ releaseDir: path.resolve(process.argv[2]), metadataName: process.argv[3] })
  server.start().then(url => console.log(`Test release server: ${url}/good/ (loopback only; Ctrl+C stops)`)).catch(error => { console.error(error); process.exitCode = 1 })
  process.once('SIGINT', () => { void server.close() })
  process.once('SIGTERM', () => { void server.close() })
}
