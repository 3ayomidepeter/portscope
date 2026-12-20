// Fixed loopback feed for the isolated installed lab application; never packaged.
const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')
const { createReleaseServer } = require('./local-release-server.cjs')
const { validateUpdateMetadata } = require('./update-artifacts.cjs')
const { LAB_FEED, LAB_PORT } = require('./signing-lab.cjs')
const scenarios = new Set(['good', 'equal', 'older', 'missing', 'malformed', 'corrupt', 'interrupted', 'slow'])

function validateManifest(file, projectRoot = path.resolve(__dirname, '..')) {
  const root = fs.realpathSync(path.join(projectRoot, 'release', 'signing-lab'))
  const actual = fs.realpathSync(file)
  if (!actual.startsWith(root + path.sep) || path.basename(actual) !== 'manifest.json' || !fs.lstatSync(file).isFile()) throw Error('Select a completed development signing lab manifest inside this project')
  const manifest = JSON.parse(fs.readFileSync(actual, 'utf8'))
  if (manifest.kind !== 'DEVELOPMENT-SIGNED-VM-ONLY' || manifest.feed !== LAB_FEED || !Array.isArray(manifest.builds) || manifest.builds.length !== 2 || manifest.builds.map(item => item.version).join(',') !== '0.1.0,0.1.1') throw Error('Both isolated signed fixture versions must have finished building')
  return manifest
}

function validateReleaseDirectory(directory, projectRoot = path.resolve(__dirname, '..')) {
  const root = fs.realpathSync(path.join(projectRoot, 'release')), actual = fs.realpathSync(directory)
  const relative = path.relative(root, actual)
  if (!['signing-lab', 'update-e2e'].includes(relative.split(path.sep)[0]) || !relative || relative.startsWith('..') || path.isAbsolute(relative)) throw Error('The lab can serve only isolated generated fixture directories')
  const files = fs.readdirSync(actual).filter(name => name.endsWith('-setup.exe')).map(name => path.join(actual, name))
  validateUpdateMetadata(path.join(actual, 'latest.yml'), files, '0.1.1')
  return actual
}

async function startLabServer(manifestFile, scenario = 'good', negativeDirectory, projectRoot = path.resolve(__dirname, '..')) {
  if (!scenarios.has(scenario)) throw Error(`Unknown lab scenario: ${scenario}`)
  const manifest = validateManifest(manifestFile, projectRoot)
  const releaseDir = validateReleaseDirectory(negativeDirectory || manifest.builds[1].output, projectRoot)
  if (negativeDirectory && scenario !== 'good') throw Error('Unsigned/unexpected-publisher fixtures use the good transport scenario so signature rejection is tested independently')
  const source = createReleaseServer({ releaseDir })
  const origin = await source.start(), requests = []
  const connections = new Set()
  const proxy = http.createServer((request, response) => {
    const match = /^\/good\/([A-Za-z0-9._-]+)$/.exec(new URL(request.url, LAB_FEED).pathname)
    if (request.method !== 'GET' || !match) { response.writeHead(404).end(); return }
    if (requests.length < 10000) requests.push({ at: new Date().toISOString(), path: request.url })
    const upstream = http.get(`${origin}/${scenario}/${match[1]}`, incoming => {
      // The fixed lab listener is deliberately stopped/restarted between cases.
      // Do not forward origin keep-alive headers or leave pooled client sockets
      // pointing at a closed scenario server when the port is rebound.
      const headers = { ...incoming.headers, connection: 'close' }
      delete headers['keep-alive']
      delete headers['transfer-encoding']
      response.writeHead(incoming.statusCode, headers)
      incoming.pipe(response)
      incoming.on('error', error => response.destroy(error))
    })
    upstream.on('error', error => response.destroy(error))
    response.on('close', () => upstream.destroy())
  })
  proxy.on('connection', socket => { connections.add(socket); socket.on('close', () => connections.delete(socket)) })
  try { await new Promise((resolve, reject) => { proxy.once('error', reject); proxy.listen(LAB_PORT, '127.0.0.1', resolve) }) }
  catch (error) { await source.close(); throw error }
  return { requests, feed: LAB_FEED, async close() { for (const socket of connections) socket.destroy(); await new Promise(resolve => proxy.close(resolve)); await source.close() } }
}

module.exports = { scenarios, validateManifest, validateReleaseDirectory, startLabServer }
if (require.main === module) {
  if (!process.argv[2]) throw Error('Usage: node scripts/signing-lab-server.cjs <lab-manifest> [good|equal|older|missing|malformed|corrupt|interrupted|slow] [unsigned-or-other-publisher-0.1.1-directory]')
  startLabServer(process.argv[2], process.argv[3], process.argv[4]).then(server => {
    console.log(`DEVELOPMENT SIGNING LAB ONLY: ${server.feed}; scenario=${process.argv[3] || 'good'}. Ctrl+C stops the server.`)
    let closing = false
    const stop = async () => { if (closing) return; closing = true; await server.close(); const evidence = path.join(path.dirname(path.resolve(process.argv[2])), `server-requests-${Date.now()}.json`); fs.writeFileSync(evidence, JSON.stringify({ scenario: process.argv[3] || 'good', requests: server.requests }, null, 2) + '\n'); console.log(`Request evidence: ${evidence}`) }
    process.once('SIGINT', () => { void stop() }); process.once('SIGTERM', () => { void stop() })
  }).catch(error => { console.error(error); process.exitCode = 1 })
}
