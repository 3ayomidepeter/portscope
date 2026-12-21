const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { createRequire } = require('node:module')
const yaml = require('js-yaml')

const root = __dirname
const read = relative => fs.readFileSync(path.join(root, relative), 'utf8')

test('serial integration uses an isolated native Linux job without weakening sandboxing', () => {
  const workflow = yaml.load(read('.github/workflows/serial-integration.yml'))
  assert.deepEqual(workflow.permissions, { contents: 'read' })
  assert.deepEqual(workflow.on.push.branches, ['main'])
  assert.ok('pull_request' in workflow.on && 'workflow_dispatch' in workflow.on)
  const job = workflow.jobs['virtual-serial']
  assert.equal(job['runs-on'], 'ubuntu-24.04')
  const steps = job.steps
  assert.equal(steps.find(step => step.uses === 'actions/setup-node@v4').with['node-version'], 24)
  assert.equal(steps.find(step => step.uses === 'actions/setup-python@v5').with['python-version'], '3.13')
  assert.ok(steps.some(step => step.run === 'npm ci'))
  assert.ok(steps.some(step => step.run?.includes('python -m venv .venv') && step.run.includes('-r emulator/requirements.txt')))
  const native = steps.findIndex(step => step.run?.includes('npm run test:serial:integration'))
  assert.equal(steps[native].run.trim(), 'set -o pipefail\nnpm run test:serial:integration 2>&1 | tee test-results/serial-integration/native.log')
  const sandbox = steps.findIndex(step => step.run === 'bash scripts/ci-linux-sandbox.sh')
  const electron = steps.findIndex(step => step.run?.includes('xvfb-run -a npm run smoke:serial'))
  assert.ok(native > 0 && sandbox > native && electron > sandbox)
  for (const step of steps) {
    assert.notEqual(step['continue-on-error'], true)
    assert.doesNotMatch(step.run || '', /--no-sandbox|chmod\s+.*\/dev|usermod|binding-mock|socat/)
    if (step.run?.includes('| tee ')) assert.match(step.run, /set -o pipefail/)
  }
  const upload = steps.find(step => step.uses === 'actions/upload-artifact@v4')
  assert.equal(upload.if, 'failure()')
  assert.equal(upload.with.path, 'test-results/serial-integration/')
})

test('all existing workflow YAML still parses and retains platform jobs', () => {
  for (const filename of fs.readdirSync(path.join(root, '.github/workflows'))) {
    if (!/\.ya?ml$/.test(filename)) continue
    const workflow = yaml.load(read(`.github/workflows/${filename}`))
    assert.ok(workflow.name && workflow.on && workflow.jobs, filename)
  }
  const packaging = yaml.load(read('.github/workflows/package.yml'))
  assert.deepEqual(packaging.jobs.package.strategy.matrix.include.map(row => row.name).sort(), ['linux-x64', 'mac-arm64', 'mac-x64', 'windows-x64'])
  const ci = yaml.load(read('.github/workflows/ci.yml'))
  assert.equal(ci.jobs.verify.strategy.matrix.os.length, 3)
})

test('Linux smoke inherits the repository virtual environment and validates it before Electron', () => {
  const job = yaml.load(read('.github/workflows/serial-integration.yml')).jobs['virtual-serial']
  assert.equal(job.defaults.run['working-directory'], '${{ github.workspace }}')
  const steps = job.steps
  const setup = steps.findIndex(step => step.uses === 'actions/setup-python@v5')
  const environment = steps.findIndex(step => step.name === 'Create isolated Python environment')
  const verify = steps.findIndex(step => step.name === 'Verify serial smoke Python environment')
  const electron = steps.findIndex(step => step.run?.includes('xvfb-run -a npm run smoke:serial'))
  assert.ok(setup >= 0 && environment > setup && verify > environment && electron > verify)
  assert.equal(steps[setup].with['python-version'], '3.13')
  assert.match(steps[environment].run, /python -m venv \.venv/)
  assert.match(steps[environment].run, /\.venv\/bin\/python -m pip install -r emulator\/requirements\.txt/)
  assert.ok(steps[environment].run.includes('echo "PORTSCOPE_TEST_PYTHON=$GITHUB_WORKSPACE/.venv/bin/python" >> "$GITHUB_ENV"'))
  assert.equal(steps[verify].shell, 'bash')
  for (const command of ['set -euo pipefail', 'test -x "$PORTSCOPE_TEST_PYTHON"', '"$PORTSCOPE_TEST_PYTHON" --version', '"$PORTSCOPE_TEST_PYTHON" -c "import serial, pytest"']) {
    assert.ok(steps[verify].run.includes(command), command)
  }
  assert.equal(steps[electron].run.trim(), 'set -o pipefail\nxvfb-run -a npm run smoke:serial 2>&1 | tee test-results/serial-integration/electron.log')
  assert.equal(JSON.parse(read('package.json')).scripts['smoke:serial'], 'node scripts/build-serial-smoke.cjs && electron test-results/serial-integration/build/main.cjs')
  for (const env of [job.env, steps[electron].env]) assert.ok(!env || !Object.hasOwn(env, 'PORTSCOPE_TEST_PYTHON'))
})

test('compiled Electron smoke keeps Python helpers external and resolves Python from their source directory', async t => {
  const { build } = await import('vite')
  const config = require('./scripts/build-serial-smoke.cjs').serialSmokeConfig()
  const result = await build({ ...config, logLevel: 'silent', build: { ...config.build, write: false } })
  const chunks = (Array.isArray(result) ? result : [result]).flatMap(output => output.output).filter(output => output.type === 'chunk')
  assert.ok(chunks.length > 0)
  for (const chunk of chunks) {
    for (const id of Object.keys(chunk.modules)) assert.doesNotMatch(id, /python-(?:serial|emulator)\.cjs/, 'Python helper must not acquire the bundle __dirname')
  }
  const helper = chunks.flatMap(chunk => chunk.imports).find(id => /python-serial\.cjs$/.test(id))
  assert.ok(helper, 'The real serial fixture helper must be a runtime external import')
  assert.equal(path.resolve(config.build.outDir, helper), path.join(root, 'scripts/python-serial.cjs'))
  const fromBundle = createRequire(path.join(config.build.outDir, 'main.cjs'))
  assert.equal(typeof fromBundle(helper).startSerialFixture, 'function')
  const fromSerial = createRequire(fromBundle.resolve(helper))
  const { pythonExecutable } = fromSerial('./python-emulator.cjs')
  const original = process.env.PORTSCOPE_TEST_PYTHON
  t.after(() => { if (original === undefined) delete process.env.PORTSCOPE_TEST_PYTHON; else process.env.PORTSCOPE_TEST_PYTHON = original })

  delete process.env.PORTSCOPE_TEST_PYTHON
  const expected = path.join(root, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python')
  if (fs.existsSync(expected)) assert.equal(pythonExecutable(), expected)
  else assert.throws(pythonExecutable, error => error.message.includes(`Python test environment missing at ${expected}.`))
  // Path selection only: no executable, Python process or native port is opened.
  process.env.PORTSCOPE_TEST_PYTHON = process.execPath
  assert.equal(pythonExecutable(), process.execPath)
  const missing = path.join(config.build.outDir, 'missing-venv', 'python')
  process.env.PORTSCOPE_TEST_PYTHON = missing
  assert.throws(pythonExecutable, error => error.message.includes(`Python test environment missing at ${missing}.`))
})

test('native serial configuration uses one isolated fork with no script or project overrides', async () => {
  const config = (await import(pathToFileURL(path.join(root, 'vitest.serial.config.mts')).href)).default
  assert.deepEqual(config.test, {
    environment: 'node', pool: 'forks', maxWorkers: 1, fileParallelism: false, isolate: true,
    include: ['src/main/services/serial-python.integration.ts'], testTimeout: 30000, hookTimeout: 30000,
  })
  assert.deepEqual(Object.keys(config), ['test'])
  const pkg = JSON.parse(read('package.json'))
  assert.equal(pkg.scripts['test:serial:integration'], 'vitest run --config vitest.serial.config.mts')
  assert.ok(JSON.parse(read('tsconfig.json')).include.includes('vitest.serial.config.mts'))
})

test('serial testing remains opt-in and outside production packaging', () => {
  const pkg = JSON.parse(read('package.json'))
  assert.match(pkg.scripts['test:serial:integration'], /vitest\.serial\.config\.mts/)
  assert.match(pkg.scripts['smoke:serial'], /serial-smoke/)
  assert.match(read('emulator/requirements.txt'), /^pyserial==3\.5\r?$/im)
  for (const filename of ['src/main/index.ts', 'src/preload/index.ts', 'electron.vite.config.ts']) {
    assert.doesNotMatch(read(filename), /serial-fixture|virtual.serial|serial-smoke|serial:fixture/)
  }
})

test('binary firmware acceptance preserves isolated forks and runs sequentially before native PTY coverage', async () => {
  const config = (await import(pathToFileURL(path.join(root, 'vitest.firmware.config.mts')).href)).default
  assert.equal(config.test.pool, 'forks')
  assert.equal(config.test.maxWorkers, 1)
  assert.equal(config.test.isolate, true)
  assert.equal(config.test.fileParallelism, false)
  assert.deepEqual(config.test.include, ['src/main/services/firmware-python.integration.ts'])
  const pkg = JSON.parse(read('package.json'))
  assert.equal(pkg.scripts['test:firmware:integration'], 'node scripts/build-firmware-test-client.cjs && vitest run --config vitest.firmware.config.mts')
  const steps = yaml.load(read('.github/workflows/serial-integration.yml')).jobs['virtual-serial'].steps
  const firmware = steps.findIndex(step => step.name === 'Binary firmware TCP acceptance')
  const native = steps.findIndex(step => step.name === 'Native serialport integration')
  assert.ok(firmware > 0 && native > firmware)
  assert.equal(steps[firmware].run.trim(), 'set -o pipefail\nnpm run test:firmware:integration 2>&1 | tee test-results/serial-integration/firmware.log')
})
