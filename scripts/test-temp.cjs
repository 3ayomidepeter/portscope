// Test fixtures only: normalize the trusted temporary root BEFORE creating files.
// Windows runners may supply an 8.3 alias; macOS commonly supplies /var rather
// than /private/var. Never use this helper to resolve untrusted artifact paths:
// production validators must still see and reject their links/linked parents.
const fs = require('node:fs')
const os = require('node:os')

function testTempRoot(trustedRoot = os.tmpdir()) {
  return fs.realpathSync.native(trustedRoot)
}

module.exports = { testTempRoot }
