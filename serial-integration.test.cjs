const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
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
