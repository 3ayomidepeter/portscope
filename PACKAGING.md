# Desktop packaging

PortScope is an AI-assisted prototype. The local preview packages are **unsigned**; a checksum is an integrity check, not a digital signature or proof of publisher identity. No artifacts are published by these commands.

## Prerequisites and commands

Use Windows x64, Node.js 24 and npm, with network access for npm and electron-builder's Electron, NSIS and Windows resource tools. Open PowerShell in the project directory. If script execution blocks npm, use `npm.cmd` as below.

```powershell
npm.cmd ci
npm.cmd test
npm.cmd run typecheck
npm.cmd run build
npm.cmd run smoke
npm.cmd run pack:win
npm.cmd run smoke:packaged
npm.cmd run dist:win
npm.cmd run dist:portable
npm.cmd run dist:windows # build both and checksum them together
Get-FileHash -Algorithm SHA256 .\release\PortScope-0.1.0-win-x64-setup.exe
Get-FileHash -Algorithm SHA256 .\release\PortScope-0.1.0-win-x64-portable.exe
Get-Content .\release\SHA256SUMS.txt
```

Compare each `Get-FileHash` value to the matching line in `SHA256SUMS.txt`. Obtain the expected checksum through a trusted channel; a checksum accompanying a file can itself be replaced. The output directory is `release/`: `win-unpacked/` holds the unpacked application; the installer and portable executable have `setup` and `portable` suffixes. The scripts build the Electron Vite output first, do not publish, and suppress signing credential discovery for local unsigned builds. `smoke:packaged` starts the unpacked executable with a temporary isolated test profile under `release/` and uses a local debugging connection only for the test. It requires a desktop session and real read-only discovery to succeed.

Windows artifact names now include `win`; older files in `release/` are not removed automatically. Check the current manifest and file names before distributing a build.

Each checksum manifest contains only the requested artifacts reported by that electron-builder invocation. A single-target build replaces the manifest with that target alone; use `dist:windows` when the Windows installer and portable executable must share a manifest. A missing expected target fails the build. Linux x64 names use electron-builder's `amd64` for DEB and `x86_64` for AppImage.

## Packaging architecture and native modules

electron-builder packages `out/` and production dependencies into ASAR and unpacks `.node` native bindings. The bundled `@serialport/bindings-cpp` includes a Windows x64 Node-API 8 prebuild. Rebuilding is disabled for this x64 preview because this prebuild is used; the packaged smoke test verifies that discovery can load it under the packaged Electron runtime. If the serialport version, architecture or Electron runtime changes, repeat the packaged discovery check and rebuild with appropriate Python and Visual C++ tools if the prebuild is unavailable or incompatible. Never open a physical port as part of discovery. The simulator stays available if the native module fails.

## Install and uninstall

Run the unsigned setup executable, choose a per-user installation directory and follow the assisted installer. A desktop shortcut may be selected; the Start menu shortcut is installed. The installer can offer to launch the application at completion. Uninstall through Windows Settings → Apps or the Start menu uninstaller. User preferences are not explicitly deleted by the installer configuration. The portable executable runs without installing. Windows may warn that an unsigned publisher is unknown. Installation and uninstallation should be verified on a clean Windows machine before distribution.

## Future signing

Release signing requires an appropriate code-signing certificate and private-key access (prefer a hardware-backed or managed signing service), secure storage and restricted access in CI, and a trusted timestamp service. Configure the signing service or electron-builder's documented `CSC_LINK`/`CSC_KEY_PASSWORD` or Windows-specific equivalents only in a controlled release pipeline; never commit a certificate, private key or password. The local preview wrapper intentionally removes these variables and disables identity discovery, so it does not sign. A separate reviewed release workflow must explicitly enable signing and supply the correct certificate and RFC 3161 timestamp configuration. Validate the final installer and executable with `Get-AuthenticodeSignature` and verify the timestamp and trust chain on a clean Windows system. Set up secret protection, access controls and audit logging in CI before release. This project does not currently provide a signed-release pipeline.

## Troubleshooting and limits

If packaging cannot download Electron or NSIS, check network access and proxy configuration; repeat the command rather than copying unknown binaries. If discovery reports an error, verify the unpacked native binding and architecture and retry; this does not disable SIM-01. Compare physical ports with Windows Device Manager before and after attaching a known adapter, without opening them. No physical communication is implemented. macOS and Linux packages, signed releases and clean-machine installation are not verified by the local build alone.

## macOS and Linux previews

Build on the target OS and CPU with Node.js 24 and `npm ci`: `npm run dist:mac` produces DMG and ZIP for the native x64 or arm64 host; `npm run dist:linux` produces x64 DEB and AppImage. `npm run dist:deb` and `npm run dist:appimage` build individual Linux targets. Debian metadata needs the actual project URL: set `PORTSCOPE_HOMEPAGE` to its HTTP(S) URL before a local DEB build. GitHub Actions supplies the real repository URL automatically. The generic package maintainer label is not an assertion of an individual's authorship; replace it with verified contact information before distribution. Linux integration uses a desktop entry and the provided icon sizes.

On macOS, open the DMG or extract the ZIP and copy PortScope to Applications; remove it from Applications to uninstall. Unsigned apps may be blocked by Gatekeeper and have not been notarized. On Ubuntu, install a trusted DEB with `sudo apt install ./PortScope-0.1.0-linux-amd64.deb` and remove it with `sudo apt remove portscope`. For AppImage, make the downloaded file executable and run it; delete it to remove that distribution. AppImage may require the distribution's FUSE compatibility package. These installation and removal paths are instructions, not verified results.

Each native host uses its matching `@serialport/bindings-cpp` Node-API prebuild, not the Windows binary. Rebuilding is disabled; if a prebuild is missing or incompatible, configure and validate a native rebuild on that target rather than shipping a different platform's binary. Packaging workflows execute `SerialPort.list()` with Electron against the packaged ASAR and unpacked native binding. This is read-only and does not open a port. `npm run verify:native -- <path-to-app.asar/node_modules/serialport>` performs the same check. The macOS and Linux packages and this packaged check still require execution on those systems.

Manifests are `release/SHA256SUMS-mac-x64.txt`, `SHA256SUMS-mac-arm64.txt`, and `SHA256SUMS-linux-x64.txt`. Verify on macOS with `shasum -a 256 -c SHA256SUMS-mac-arm64.txt` (substitute x64 as needed), or Linux with `sha256sum -c SHA256SUMS-linux-x64.txt`, from the artifact directory. Windows retains `SHA256SUMS.txt`. Do not treat a checksum as a signature.

For Linux, inspect the device's ownership and groups with `ls -l /dev/ttyUSB* /dev/ttyACM*` and `id`; distribution policies may grant access through groups such as `dialout`. Ask the system administrator to apply the local policy and reconnect or log in again if necessary. PortScope never changes group membership, udev rules, permissions or drivers. Discovery may be incomplete even when a port cannot be opened; physical communication remains disabled.

macOS hardened-runtime configuration is prepared for a future signing process, but previews explicitly disable identity discovery and signing. Distribution outside a trusted local environment requires a real Apple Developer ID Application certificate, secure private key access, hardened-runtime entitlements appropriate to the final app, Apple notarization credentials, notarization and stapling, and verification on a clean macOS system. No certificate, notarization, or signed build is supplied here. Windows signing similarly requires a separate reviewed pipeline.

The development dependency audit on this checkout reported 12 moderate and one high advisory. The high finding is in `tar`, used by build/rebuild tooling: untrusted archives could cause extraction escapes or denial of service. Moderate findings include glob matching and regular-expression denial of service in electron-builder's build chain. `npm audit --omit=dev` reported no production dependency advisories in the prior review, but does not assess Electron itself. Avoid untrusted build inputs, use isolated runners with minimal permissions, and revisit upstream updates. A forced audit fix proposes a breaking electron-builder downgrade and was not applied; no claim is made that the build environment is vulnerability-free.
