const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const crypto = require('node:crypto')
const { spawnSync } = require('node:child_process')

// Exercise the real shell script on Linux with mocked downloads and sudo; never change ownership.
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'portscope-sandbox-test-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const workspace = path.join(root, 'workspace'), bin = path.join(root, 'bin')
  const dist = path.join(workspace, 'node_modules', 'electron', 'dist')
  fs.mkdirSync(dist, { recursive: true }); fs.mkdirSync(bin)
  const helper = path.join(dist, 'chrome-sandbox'), log = path.join(root, 'calls')
  fs.writeFileSync(helper, 'official helper', { mode: 0o755 })
  fs.writeFileSync(log, '')
  const archive = path.join(root, 'archive'), sums = path.join(root, 'sums'), official = path.join(root, 'official')
  fs.writeFileSync(archive, 'mock archive'); fs.writeFileSync(official, 'official helper')
  const hash = crypto.createHash('sha256').update('mock archive').digest('hex')
  fs.writeFileSync(sums, `${hash} *electron-v45.8.1-linux-x64.zip\n`)
  const command = (name, body) => fs.writeFileSync(path.join(bin, name), `#!/usr/bin/env bash\nset -euo pipefail\n${body}\n`, { mode: 0o755 })
  command('npx', 'echo "npx $*" >> "$MOCK_LOG"')
  command('node', 'if [[ "$*" == *version* ]]; then echo 45.8.1; else echo x64; fi')
  command('curl', 'out=""; url=""; while (( $# )); do if [[ "$1" == -o ]]; then out="$2"; shift 2; else [[ "$1" == https://* ]] && url="$1"; shift; fi; done; if [[ "$url" == */SHASUMS256.txt ]]; then cp "$MOCK_SUMS" "$out"; else cp "$MOCK_ARCHIVE" "$out"; fi')
  command('unzip', 'cat "$MOCK_OFFICIAL"')
  command('sudo', 'echo "sudo $*" >> "$MOCK_LOG"')
  command('stat', 'if [[ "$2" == "%u:%g:%a:%h" ]]; then grep -q "sudo -n /usr/bin/python3" "$MOCK_LOG"; echo 0:0:4755:1; else exec /usr/bin/stat "$@"; fi')
  const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, GITHUB_ACTIONS: 'true', RUNNER_OS: 'Linux', RUNNER_ENVIRONMENT: 'github-hosted', GITHUB_WORKSPACE: workspace, RUNNER_TEMP: root, MOCK_LOG: log, MOCK_ARCHIVE: archive, MOCK_SUMS: sums, MOCK_OFFICIAL: official }
  const run = overrides => spawnSync('bash', [path.join(__dirname, 'scripts', 'ci-linux-sandbox.sh')], { cwd: workspace, env: { ...env, ...overrides }, encoding: 'utf8' })
  return { run, log, helper, official, archive }
}

const linuxOnly = { skip: process.platform !== 'linux' }
test('Linux runner setup verifies the archive before invoking mocked ownership changes', linuxOnly, t => {
  const f = fixture(t), result = f.run()
  assert.equal(result.status, 0, result.stderr)
  const calls = fs.readFileSync(f.log, 'utf8')
  assert.match(calls, /^npx --no-install install-electron/m)
  assert.match(calls, /sudo -n \/usr\/bin\/python3 -I - /)
  assert.ok(calls.indexOf('npx ') < calls.indexOf('sudo '))
})

test('Linux runner setup rejects a helper that differs from the verified archive', linuxOnly, t => {
  const f = fixture(t); fs.writeFileSync(f.official, 'different helper')
  const result = f.run()
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /differs from the official/)
  assert.doesNotMatch(fs.readFileSync(f.log, 'utf8'), /sudo /)
})

test('Linux runner setup rejects missing helpers, symlinks and invalid archive hashes before sudo', linuxOnly, t => {
  const f = fixture(t); fs.unlinkSync(f.helper)
  assert.notEqual(f.run().status, 0)
  assert.doesNotMatch(fs.readFileSync(f.log, 'utf8'), /sudo /)
  fs.symlinkSync(f.official, f.helper)
  assert.notEqual(f.run().status, 0)
  assert.doesNotMatch(fs.readFileSync(f.log, 'utf8'), /sudo /)
  fs.unlinkSync(f.helper); fs.writeFileSync(f.helper, 'official helper', { mode: 0o755 })
  fs.writeFileSync(f.archive, 'tampered archive')
  assert.notEqual(f.run().status, 0)
  assert.doesNotMatch(fs.readFileSync(f.log, 'utf8'), /sudo /)
})

test('Linux runner setup refuses local and self-hosted machines before installation', linuxOnly, t => {
  const f = fixture(t)
  for (const overrides of [{ GITHUB_ACTIONS: 'false' }, { RUNNER_ENVIRONMENT: 'self-hosted' }]) {
    const result = f.run(overrides)
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /restricted to GitHub-hosted/)
  }
  assert.equal(fs.readFileSync(f.log, 'utf8'), '')
})
