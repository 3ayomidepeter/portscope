// Node launcher bundles only the tested service into an ignored harness directory.
// Neither this launcher nor its localhost configuration enters production packages.
const fs = require('node:fs')
const path = require('node:path')
const { spawn } = require('node:child_process')

async function main() {
  const root = path.resolve(__dirname, '..')
  const fixturesRoot = fs.realpathSync(path.join(root, 'release', 'update-e2e'))
  const selected = process.argv[2] || JSON.parse(fs.readFileSync(path.join(fixturesRoot, 'latest-run.json'), 'utf8')).manifest
  const manifestFile = fs.realpathSync(selected)
  if (!manifestFile.startsWith(fixturesRoot + path.sep) || path.basename(manifestFile) !== 'manifest.json') throw Error('Select a manifest under release/update-e2e only')
  const { build } = await import('vite')
  const outDir = path.join(path.dirname(manifestFile), 'harness')
  await build({
    configFile: false, publicDir: false, logLevel: 'warn',
    build: {
      outDir, emptyOutDir: false, target: 'node22', minify: false,
      lib: {
        entry: {
          'production-updates': path.join(root, 'src/main/services/production-updates.ts'),
          'update-ipc': path.join(root, 'src/main/ipc/updates.ts'),
        },
        formats: ['cjs'], fileName: (_format, name) => `${name}.cjs`,
      },
      rollupOptions: { external: id => !id.startsWith('.') && !path.isAbsolute(id) },
    },
  })
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const child = spawn(require('electron'), [path.join(__dirname, 'update-e2e-run.cjs'), manifestFile], { cwd: root, env, stdio: 'inherit', windowsHide: true })
  const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', (status, signal) => signal ? reject(Error(`Electron integration harness exited with ${signal}`)) : resolve(status)) })
  if (code !== 0) throw Error(`Electron update integration failed with exit code ${code}`)
}
main().catch(error => { console.error(error); process.exitCode = 1 })
