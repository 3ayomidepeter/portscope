import { app } from 'electron'
import { join } from 'node:path'
import '../src/main/index'

declare const __PORTSCOPE_SIGNING_LAB__: { id: string }
// A separate application identity and profile prevent changing installed PortScope.
app.setName('PortScope Signing Lab')
app.setPath('userData', join(app.getPath('appData'), `PortScopeSigningLab-${__PORTSCOPE_SIGNING_LAB__.id}`))
app.on('browser-window-created', (_event, window) => {
  const title = 'PortScope Signing Lab — DEVELOPMENT CERTIFICATE — DISPOSABLE VM ONLY'
  window.setTitle(title)
  window.on('page-title-updated', event => { event.preventDefault(); window.setTitle(title) })
})
