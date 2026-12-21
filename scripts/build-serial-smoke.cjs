// Test-only entry: never built into out/ or packaged with the application.
const path = require('node:path')
const { builtinModules } = require('node:module')

async function main() {
  if (process.platform !== 'linux' && !process.argv.includes('--build-only')) {
    throw Error('The real serial walkthrough requires Linux PTYs. Windows/macOS execution is unsupported; no substitute transport is used.')
  }
  const root = path.resolve(__dirname, '..')
  const { build } = await import('vite')
  await build({
    configFile: false,
    plugins: [{
      name: 'external-test-process-helpers',
      resolveId(source, importer) {
        // Keep process helpers in their source directory so their venv/cwd
        // resolution is unchanged. This local absolute path is test-only.
        if (source.endsWith('.cjs') && source.startsWith('.') && importer) {
          return { id: path.resolve(path.dirname(importer), source), external: true }
        }
      },
    }],
    build: {
      outDir: path.join(root, 'test-results/serial-integration/build'),
      emptyOutDir: true,
      target: 'node24',
      minify: false,
      lib: { entry: path.join(__dirname, 'serial-smoke-main.ts'), formats: ['cjs'], fileName: () => 'main.cjs' },
      rollupOptions: { external: id => id === 'electron' || id === 'serialport' || id.startsWith('node:') || builtinModules.includes(id) },
    },
  })
}
main().catch(error => { console.error(error); process.exitCode = 1 })
