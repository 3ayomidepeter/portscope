// Compile-only verification. Creates no certificate/key, changes no trust and runs no installer.
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { buildLabBundle } = require('./signing-lab-build.cjs')

async function main() {
  const base = path.resolve(__dirname, '..', 'release', 'signing-lab')
  fs.mkdirSync(base, { recursive: true })
  const output = fs.mkdtempSync(path.join(base, 'compile-only-'))
  // These impossible public placeholders are compilation inputs, not credentials.
  // The PFX path is never created/read and no signing build is invoked.
  const id = '0'.repeat(32)
  const state = { kind: 'DISPOSABLE-VM-ONLY', id, computerName: os.hostname(), directory: output, pfxPath: path.join(output, 'development-only.pfx'), publisher: `PortScope Development Only ${id}`, thumbprint: '0'.repeat(40), certificateSha256: '0'.repeat(64), expiresAt: new Date(Date.now() + 86400000).toISOString() }
  const bundle = await buildLabBundle(state, output)
  console.log(`LAB_COMPILE_ONLY=${bundle}; provider alias and isolated user-data entry verified; no signing or installation performed`)
}
main().catch(error => { console.error(error); process.exitCode = 1 })
