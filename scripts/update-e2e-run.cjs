// Electron-only integration harness: real HTTP, metadata, artifacts and upstream
// integrity verification. No installation implementation exists in the test adapter.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { setTimeout: delay } = require('node:timers/promises')
const { app, BrowserWindow, ipcMain } = require('electron')
const { AppUpdater, NsisUpdater } = require('electron-updater')
const { ElectronHttpExecutor } = require('electron-updater/out/electronHttpExecutor')
const { findFile } = require('electron-updater/out/providers/Provider')
const yaml = require('js-yaml')
const { createReleaseServer } = require('./local-release-server.cjs')
const { loadLocalPage } = require('./update-e2e-page.cjs')
// This harness owns its exit; closing its temporary IPC windows must not end later cases.
app.on('window-all-closed', () => {})

class IntegrityDownloadUpdater extends AppUpdater {
  async doDownloadUpdate(downloadUpdateOptions) {
    const { provider, info } = downloadUpdateOptions.updateInfoAndProvider
    const fileInfo = findFile(provider.resolveFiles(info), 'exe')
    return this.executeDownload({
      fileExtension: 'exe', fileInfo, downloadUpdateOptions,
      task: (destination, options) => this.httpExecutor.download(fileInfo.url, destination, options),
      done: event => { this.dispatchUpdateDownloaded(event); return Promise.resolve() },
    })
  }
  quitAndInstall() { throw Error('Installation does not exist in the integrity integration adapter') }
}

async function hash(file, algorithm = 'sha512', encoding = 'base64') {
  const digest = crypto.createHash(algorithm)
  for await (const chunk of fs.createReadStream(file)) digest.update(chunk)
  return digest.digest(encoding)
}

async function waitFor(predicate, description, timeout = 20000) {
  const until = Date.now() + timeout
  while (!predicate()) {
    if (Date.now() >= until) throw Error(`Timed out waiting for ${description}`)
    await delay(20)
  }
}

async function main() {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw Error('Run the generated NSIS fixture integration on Windows x64')
  const manifestFile = path.resolve(process.argv[2])
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'))
  const sessionDir = path.dirname(manifestFile)
  const runtime = fs.mkdtempSync(path.join(sessionDir, 'runtime-'))
  const electronProfile = path.join(runtime, 'electron-profile')
  fs.mkdirSync(electronProfile, { recursive: true })
  app.setPath('userData', electronProfile)
  await app.whenReady()
  const { ProductionUpdates } = require(path.join(sessionDir, 'harness', 'production-updates.cjs'))
  const { registerUpdateIpc } = require(path.join(sessionDir, 'harness', 'update-ipc.cjs'))
  const oldBuild = manifest.builds.find(build => build.version === '0.1.0')
  const newBuild = manifest.builds.find(build => build.version === '0.1.1')
  assert.ok(oldBuild && newBuild, 'Both real isolated application builds must exist')
  const oldPackage = JSON.parse(fs.readFileSync(path.join(oldBuild.output, 'win-unpacked/resources/app.asar/package.json'), 'utf8'))
  const newPackage = JSON.parse(fs.readFileSync(path.join(newBuild.output, 'win-unpacked/resources/app.asar/package.json'), 'utf8'))
  assert.equal(oldPackage.version, '0.1.0')
  assert.equal(newPackage.version, '0.1.1')
  const sourceRoot = path.resolve(__dirname, '..')
  assert.equal(JSON.parse(fs.readFileSync(path.join(sourceRoot, 'package.json'), 'utf8')).version, manifest.sourceVersion)
  const oldArtifactHash = await hash(oldBuild.artifacts[0].path, 'sha256', 'hex')
  assert.equal(oldArtifactHash, oldBuild.artifacts[0].sha256, 'The 0.1.0 artifact matches its generated build manifest')
  assert.equal(await hash(newBuild.artifacts[0].path, 'sha256', 'hex'), newBuild.artifacts[0].sha256, 'The 0.1.1 artifact matches its generated build manifest')
  const server = createReleaseServer({ releaseDir: newBuild.output, metadataName: path.basename(newBuild.metadata) })
  const origin = await server.start()
  const records = []
  const uiLoadDiagnostics = []
  let caseIndex = 0
  const active = new Set()
  const makeService = (scenario, native = false) => {
    const directory = path.join(runtime, `${++caseIndex}-${scenario}${native ? '-signature' : ''}`)
    fs.mkdirSync(directory, { recursive: true })
    const configPath = path.join(directory, 'app-update.yml')
    const feed = { provider: 'generic', url: `${origin}/${scenario}/`, channel: 'latest' }
    fs.writeFileSync(configPath, yaml.dump({ ...feed, updaterCacheDirName: 'cache', publisherName: 'Ayomide Olowooje Peter' }))
    const adapter = {
      version: oldPackage.version, name: 'PortScope isolated update test', isPackaged: true,
      appUpdateConfigPath: configPath, userDataPath: directory, baseCachePath: directory,
      whenReady: () => app.whenReady(), quit: () => { throw Error('Test cannot quit for installation') },
      relaunch: () => { throw Error('Test cannot relaunch for installation') }, onQuit: () => { throw Error('Automatic installation must remain disabled') },
    }
    const updater = native ? new NsisUpdater(null, adapter) : new IntegrityDownloadUpdater(null, adapter)
    updater.httpExecutor = new ElectronHttpExecutor()
    updater.setFeedURL(feed)
    updater.disableDifferentialDownload = true
    const errors = []
    updater.logger = { info() {}, warn(message) { console.log(`[updater warning] ${message}`) }, error() {} }
    const captureError = error => errors.push({ code: error.code || null, message: error.message })
    updater.on('error', captureError)
    const originalErrorListeners = updater.listenerCount('error')
    const service = new ProductionUpdates(updater, adapter.version, 'win32', 'x64', () => {}, false, { policy: { kind: 'integrity-test' } })
    const fixture = {
      service, updater, errors, directory,
      setScenario(next) { updater.setFeedURL({ ...feed, url: `${origin}/${next}/` }) },
      dispose() {
        if (!active.has(fixture)) return
        service.dispose()
        const progressListeners = updater.listenerCount('download-progress')
        const errorListeners = updater.listenerCount('error')
        updater.removeListener('error', captureError)
        active.delete(fixture)
        assert.equal(progressListeners, 0, 'Service progress listeners are cleaned up')
        assert.equal(errorListeners, originalErrorListeners, 'Service error listener is cleaned up')
      },
    }
    active.add(fixture)
    return fixture
  }
  const run = async (name, action) => {
    const started = Date.now()
    console.log(`UPDATE E2E: ${name}`)
    let failure
    try { await action() } catch (error) { failure = error }
    for (const fixture of [...active]) {
      try { fixture.dispose() } catch (error) { failure ??= error }
    }
    records.push({ name, passed: !failure, durationMs: Date.now() - started, ...(failure ? { error: failure.message } : {}) })
    if (failure) throw failure
    console.log(`PASS: ${name}`)
  }
  let passed = false
  try {
    await run('real generated 0.1.1 metadata is retrieved for the packaged 0.1.0 version without automatic download', async () => {
      const { service } = makeService('good')
      const previousRequests = server.requests.length
      const result = await service.check()
      assert.equal(result.state, 'available')
      assert.equal(result.availableVersion, '0.1.1')
      assert.ok(result.lastCheck)
      assert.ok(result.canDownload)
      assert.deepEqual(server.requests.slice(previousRequests).map(request => request.name), ['latest.yml'])
    })
    for (const scenario of ['equal', 'older']) await run(`${scenario} semantic version is not offered for download`, async () => {
      const { service } = makeService(scenario)
      const result = await service.check()
      assert.equal(result.state, 'up-to-date')
      assert.equal(result.canDownload, false)
      await assert.rejects(service.download(), /No update available/)
    })
    for (const scenario of ['missing', 'malformed']) await run(`${scenario} metadata fails and the same service recovers`, async () => {
      const fixture = makeService(scenario)
      assert.equal((await fixture.service.check()).state, 'error')
      fixture.setScenario('good')
      assert.equal((await fixture.service.check()).state, 'available')
    })
    await run('explicit download uses real generated artifact, reports progress and verifies SHA-512', async () => {
      const { service, updater, directory } = makeService('slow')
      assert.equal((await service.check()).state, 'available')
      const progress = []
      const recordProgress = info => progress.push(info.percent)
      updater.on('download-progress', recordProgress)
      try {
        const result = await service.download()
        assert.equal(result.state, 'downloaded')
        assert.equal(result.progress, 100)
        assert.equal(result.canInstall, false)
        assert.ok(progress.some(percent => percent > 0 && percent < 100), 'Intermediate HTTP download progress must be observed')
        const artifact = path.join(directory, 'cache', 'pending', server.metadata.files[0].url)
        assert.equal(await hash(artifact), server.metadata.files[0].sha512)
        assert.equal(fs.statSync(artifact).size, server.metadata.files[0].size)
        await assert.rejects(service.install(true), /Installation is disabled/)
      } finally { updater.removeListener('download-progress', recordProgress) }
    })
    await run('built React Settings, sandboxed preload and production IPC check and download the real release with visible progress', async () => {
      const { service } = makeService('slow')
      const html = path.join(runtime, 'update-ipc.html')
      fs.writeFileSync(html, `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'none'; style-src 'none'"></head><body>PortScope isolated update IPC test</body></html>`)
      const webPreferences = { preload: path.join(sourceRoot, 'out/preload/index.js'), sandbox: true, contextIsolation: true, nodeIntegration: false }
      // Exercise the foreground desktop lifecycle used by the application. Do not
      // start two hidden renderer processes together before either page is ready.
      const window = new BrowserWindow({ show: true, width: 1200, height: 800, autoHideMenuBar: true, webPreferences: { ...webPreferences } })
      let stranger
      let confirmations = 0
      const removeHandlers = registerUpdateIpc(ipcMain, window.webContents, service, true, async () => { confirmations++; throw Error('Integrity-test installation cannot request restart confirmation') })
      // The real UI discovers ports on mount. Explicitly deny hardware access in
      // this update-only harness; do not invent ports or initialize native modules.
      ipcMain.handle('ports:list', (event, ...args) => {
        if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame || args.length) throw Error('Invalid discovery request')
        throw Error('Hardware discovery is unavailable in the isolated update integration harness')
      })
      try {
        const preferences = window.webContents.getLastWebPreferences()
        assert.equal(preferences.sandbox, true)
        assert.equal(preferences.contextIsolation, true)
        assert.equal(preferences.nodeIntegration, false)
        const loadPage = async (target, file, label) => {
          try { uiLoadDiagnostics.push(await loadLocalPage(target, file, label, { processEvents: app })) }
          catch (error) { if (error.diagnostics) uiLoadDiagnostics.push(error.diagnostics); throw error }
        }
        await loadPage(window, path.join(sourceRoot, 'out/renderer/index.html'), 'Built React Settings window')
        // The second renderer exists only while verifying sender isolation.
        stranger = new BrowserWindow({ show: true, width: 640, height: 540, autoHideMenuBar: true, title: 'PortScope unauthorized sender test', webPreferences: { ...webPreferences } })
        await loadPage(stranger, html, 'Unauthorized sender window')
        const rejectedSender = await stranger.webContents.executeJavaScript(`window.portScope.updates.status().then(() => false, error => /Invalid update request/.test(error.message))`)
        assert.equal(rejectedSender, true, 'Another window cannot access the owning window update handlers')
        stranger.destroy()
        window.focus()
        const result = await window.webContents.executeJavaScript(`(async () => {
          const api = window.portScope?.updates
          if (!api || typeof api.cancelDownload !== 'function') throw Error('The actual typed preload update bridge is missing')
          if (typeof require !== 'undefined' || typeof process !== 'undefined') throw Error('Renderer Node access must remain disabled')
          async function waitFor(condition, description, timeout = 20000) {
            const deadline = Date.now() + timeout
            while (!condition()) {
              if (Date.now() >= deadline) throw Error('Timed out: ' + description)
              await new Promise(resolve => setTimeout(resolve, 25))
            }
          }
          async function rejected(operation, pattern) {
            try { await operation(); throw Error('Request was unexpectedly accepted') }
            catch (error) { if (!pattern.test(error.message)) throw error }
          }
          await rejected(() => api.check('available'), /Invalid update request/)
          await rejected(() => api.check({ url: 'http://example.invalid' }), /Invalid update request/)
          await rejected(() => api.setAutomaticChecks('yes'), /Invalid update request/)
          await rejected(() => api.install('yes'), /Invalid update request/)
          await rejected(() => api.install(true), /Installation is disabled/)
          const initial = await api.status()
          if (initial.simulated || initial.version !== '0.1.0') throw Error('Production IPC must use the real provider and generated installed version')
          if (!(await api.setAutomaticChecks(true)).automaticChecks) throw Error('Update preference did not change through preload')
          await api.setAutomaticChecks(false)
          await waitFor(() => document.querySelector('[aria-label="Settings"]'), 'built React navigation')
          document.querySelector('[aria-label="Settings"]').click()
          await waitFor(() => document.querySelector('[aria-label="Application updates"] .update-actions'), 'built React update settings')
          const panel = document.querySelector('[aria-label="Application updates"]')
          const button = text => [...panel.querySelectorAll('button')].find(item => item.textContent === text)
          if (panel.querySelector('[aria-label="Update simulation scenario"]')) throw Error('Real provider must not expose development update scenarios')
          await waitFor(() => !button('Check for updates').disabled, 'enabled Check for updates button')
          button('Check for updates').click()
          await waitFor(() => panel.querySelector('.update-status strong')?.textContent === 'Update available' && !button('Download update').disabled, 'real update availability displayed in Settings')
          const available = await api.status()
          if (available.state !== 'available' || available.availableVersion !== '0.1.1') throw Error('Real metadata did not arrive through IPC')
          button('Download update').click()
          await waitFor(() => {
            const progress = panel.querySelector('#update-progress')
            return progress && progress.value > 0 && progress.value < 100
          }, 'intermediate real download progress displayed in React')
          // Stored fixture installers are deliberately large. The loopback server
          // throttles this case to exercise UI progress; allow the full transfer.
          await waitFor(() => panel.querySelector('.update-status strong')?.textContent === 'Downloaded', 'real download completion displayed in React', 180000)
          const downloaded = await api.status()
          if (downloaded.state !== 'downloaded' || downloaded.progress !== 100 || downloaded.canInstall) throw Error('Real artifact download did not complete safely through IPC')
          if (!button('Restart and install').disabled) throw Error('Integrity-only fixture must not enable installation in React')
          await rejected(() => api.install(true), /Installation is disabled/)
          const status = await api.status()
          return { state: status.state, simulated: status.simulated, progress: status.progress, version: status.version, availableVersion: status.availableVersion }
        })()`)
        assert.deepEqual(result, { state: 'downloaded', simulated: false, progress: 100, version: '0.1.0', availableVersion: '0.1.1' })
        assert.equal(confirmations, 0)
      } finally {
        const diagnosticsFile = path.join(runtime, 'ui-load-diagnostics.json')
        fs.writeFileSync(diagnosticsFile, JSON.stringify(uiLoadDiagnostics, null, 2) + '\n')
        console.log(`UPDATE_E2E_UI_DIAGNOSTICS=${diagnosticsFile}`)
        ipcMain.removeHandler('ports:list')
        removeHandlers()
        if (stranger && !stranger.isDestroyed()) stranger.destroy()
        if (!window.isDestroyed()) window.destroy()
      }
    })
    await run('concurrent checks/downloads are rejected; cancellation aborts actual HTTP and clears partial cache', async () => {
      const { service, directory } = makeService('slow')
      const check = service.check()
      await assert.rejects(service.check(), /in progress/)
      assert.equal((await check).state, 'available')
      const download = service.download()
      await assert.rejects(service.download(), /in progress/)
      await assert.rejects(service.check(), /in progress/)
      await waitFor(() => service.status().progress > 0, 'real download progress before cancelling')
      const result = await service.cancelDownload()
      await download
      assert.equal(result.errorCode, 'cancelled')
      assert.equal(result.state, 'available')
      assert.equal(result.canCancel, false)
      const pending = path.join(directory, 'cache', 'pending')
      assert.deepEqual(fs.existsSync(pending) ? fs.readdirSync(pending) : [], [])
    })
    await run('interrupted artifact download reports error and recovers on an explicit new check and download', async () => {
      const fixture = makeService('interrupted')
      assert.equal((await fixture.service.check()).state, 'available')
      const failed = await fixture.service.download()
      assert.equal(failed.state, 'error')
      assert.equal(failed.canInstall, false)
      fixture.setScenario('good')
      assert.equal((await fixture.service.check()).state, 'available')
      assert.equal((await fixture.service.download()).state, 'downloaded')
    })
    await run('corrupted artifact is rejected by electron-updater SHA-512 verification and is never promoted', async () => {
      const { service, errors, directory } = makeService('corrupt')
      assert.equal((await service.check()).state, 'available')
      const result = await service.download()
      assert.equal(result.state, 'error')
      assert.equal(result.errorCode, 'integrity')
      assert.ok(errors.some(error => error.code === 'ERR_CHECKSUM_MISMATCH'))
      assert.equal(fs.existsSync(path.join(directory, 'cache', 'pending', server.metadata.files[0].url)), false)
    })
    await run('unmodified NsisUpdater rejects the genuine unsigned installer against the configured publisher', async () => {
      const { service, errors } = makeService('good', true)
      assert.equal((await service.check()).state, 'available')
      const result = await service.download()
      assert.equal(result.state, 'error')
      assert.equal(result.errorCode, 'signature')
      assert.ok(errors.some(error => error.code === 'ERR_UPDATER_INVALID_SIGNATURE'))
      assert.equal(result.canInstall, false)
    })
    await run('disposing an active download removes listeners and prevents late completion from changing state', async () => {
      const fixture = makeService('slow')
      await fixture.service.check()
      const download = fixture.service.download()
      await waitFor(() => fixture.service.status().progress > 0, 'real transfer before disposing')
      fixture.dispose()
      await download
      assert.equal(fixture.service.status().state, 'disabled')
      assert.equal(fixture.service.status().canInstall, false)
    })
    assert.equal(await hash(oldBuild.artifacts[0].path, 'sha256', 'hex'), oldArtifactHash, 'The original application artifact is unchanged after all failures')
    passed = true
  } finally {
    for (const fixture of [...active]) fixture.dispose()
    await server.close()
    const result = {
      passed, completedAt: new Date().toISOString(), electron: process.versions.electron,
      updater: require('electron-updater/package.json').version, oldVersion: oldPackage.version, newVersion: newPackage.version,
      installationAttempted: false, signatureVerification: 'Real NsisUpdater unsigned-installer rejection; no signing credentials supplied',
      downloadVerification: 'Real Electron HTTP and upstream AppUpdater SHA-512; non-installable test adapter',
      sourceVersionPreserved: require('../package.json').version === manifest.sourceVersion,
      cases: records, requests: server.requests, uiLoadDiagnostics,
    }
    fs.writeFileSync(path.join(runtime, 'results.json'), JSON.stringify(result, null, 2) + '\n')
    console.log(`UPDATE_E2E_RESULTS=${path.join(runtime, 'results.json')}`)
  }
}

main().then(() => app.exit(0)).catch(error => { console.error(error); app.exit(1) })
