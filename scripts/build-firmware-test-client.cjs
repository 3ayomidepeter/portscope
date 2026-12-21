// Isolated process-restart acceptance runner. Never included in out/ or packaging.
const path = require('node:path')
const { builtinModules } = require('node:module')

async function main() {
  const { build } = await import('vite')
  await build({ configFile: false, build: {
    outDir: path.resolve(__dirname, '../test-results/firmware/client-build'), emptyOutDir: true,
    target: 'node24', minify: false,
    lib: { entry: path.join(__dirname, 'firmware-test-client.ts'), formats: ['cjs'], fileName: () => 'client.cjs' },
    rollupOptions: { external: id => id.startsWith('node:') || builtinModules.includes(id) },
  } })
}
main().catch(error => { console.error(error); process.exitCode = 1 })
