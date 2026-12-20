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

Each checksum manifest contains only the requested distributions and supporting update files reported by that electron-builder invocation. A single-target build replaces the manifest with that target and its required metadata; use `dist:windows` when the Windows installer and portable executable must share a manifest. A missing expected distribution, update manifest or required blockmap fails the build. Linux x64 names use electron-builder's `amd64` for DEB and `x86_64` for AppImage.

## Application update artifacts

[electron-builder.yml](./electron-builder.yml) prepares metadata for the fixed public repository `3ayomidepeter/portscope`. Every packaging script explicitly uses `publish: 'never'`. Generating release metadata does not publish a release, establish publisher authenticity or enable production installation. These preview packages remain unsigned, and the production update service keeps installation disabled.

| Distribution | Required generated metadata | Supporting update artifacts |
| --- | --- | --- |
| Windows NSIS x64 | `latest.yml` | Setup executable and its `.blockmap` |
| Windows portable x64 | None | Portable executable; manual replacement only |
| macOS Intel x64 | `latest-x64-mac.yml` | DMG, ZIP and their `.blockmap` files |
| macOS Apple Silicon arm64 | `latest-arm64-mac.yml` | DMG, ZIP and their `.blockmap` files |
| Linux x64 | `latest-linux.yml` | Requested DEB and/or AppImage; AppImage contains its blockmap |

The macOS channels are deliberately architecture-specific (`latest-x64` and `latest-arm64`) so independent native jobs cannot overwrite each other's update metadata. The main-process provider uses the same channel naming. Windows uses `latest`; Linux uses `latest` with the updater's platform suffix. A combined Linux build produces metadata referencing both requested distributions; a single-target Linux build references only that target.

[scripts/build-with-artifacts.cjs](./scripts/build-with-artifacts.cjs) listens to the installed builder's public artifact events until finalization completes, including channel YAML emitted after its initial artifact list is formed. [scripts/update-artifacts.cjs](./scripts/update-artifacts.cjs) requires current-build metadata, validates its version, filenames, SHA-512 hashes and optional byte sizes against the generated distributions, and retains required external blockmaps. It rejects stale references, path traversal, missing files and mismatched hashes. [scripts/checksums.cjs](./scripts/checksums.cjs) then hashes distributions, metadata and supporting files with bounded memory. [scripts/stage-artifacts.cjs](./scripts/stage-artifacts.cjs) verifies the SHA-256 manifest and metadata references again before copying only those files into the workflow upload directory. The Actions upload therefore preserves the complete generated update set without a broad directory glob.

`app-update.yml` is an internal resource in the packaged application, not a public release asset. Preview package metadata also identifies the distribution so an unpacked executable is not mistaken for an installed NSIS application. Portable and DEB builds show manual-update guidance. Keep all referenced distribution filenames unchanged when preparing a future reviewed release; SHA-512 and SHA-256 provide integrity checks, not signatures.

For isolated 0.1.0/0.1.1 builds, loopback metadata and artifact tests, cancellation and corruption checks, see [END_TO_END_TESTING.md](./END_TO_END_TESTING.md). Those test builds use separate output directories and preserve the working project's version and lockfile. The packaged smoke script can inspect an isolated build with `node scripts/packaged-smoke.cjs --executable <absolute-path-inside-release-to-PortScope.exe> --version 0.1.1`; it verifies the actual version, production updater restrictions, device simulator, read-only discovery, preferences and clean shutdown. Production builds retain the device simulator and never select or expose the development update simulator; the latter's implementation remains in the shared application bundle.

## Packaging architecture and native modules

electron-builder packages `out/` and production dependencies into ASAR and unpacks `.node` native bindings. The bundled `@serialport/bindings-cpp` includes a Windows x64 Node-API 8 prebuild. Rebuilding is disabled for this x64 preview because this prebuild is used; the packaged smoke test verifies that discovery can load it under the packaged Electron runtime. If the serialport version, architecture or Electron runtime changes, repeat the packaged discovery check and rebuild with appropriate Python and Visual C++ tools if the prebuild is unavailable or incompatible. Never open a physical port as part of discovery. The simulator stays available if the native module fails.

## Install and uninstall

Run the unsigned setup executable, choose a per-user installation directory and follow the assisted installer. A desktop shortcut may be selected; the Start menu shortcut is installed. The installer can offer to launch the application at completion. Uninstall through Windows Settings → Apps or the Start menu uninstaller. User preferences are not explicitly deleted by the installer configuration. The portable executable runs without installing. Windows may warn that an unsigned publisher is unknown. Installation and uninstallation should be verified on a clean Windows machine before distribution.

## Future signing

Release signing requires an appropriate code-signing certificate and private-key access (prefer a hardware-backed or managed signing service), secure storage and restricted access in CI, and a trusted timestamp service. Never commit a certificate containing private keys or a password. The preview wrapper intentionally removes signing inputs and disables identity discovery.

The separate `npm.cmd run release:win` and `npm run release:mac` commands prepare validated signed candidates under a unique directory inside `release/signed/`, with `publish: 'never'`. They enforce credential preflight, `forceCodeSigning`, exact publisher validation and timestamp/notarization checks before writing accepted checksum/evidence files. They fail when legitimate credentials are absent. They do not enable production update installation, publish assets or replace the current preview workflows. See [SIGNING.md](./SIGNING.md) for secure inputs and installed-version compatibility, and [RELEASE_READINESS.md](./RELEASE_READINESS.md) for actual execution and remaining prerequisites.

## Troubleshooting and limits

If packaging cannot download Electron or NSIS, check network access and proxy configuration; repeat the command rather than copying unknown binaries. If discovery reports an error, verify the unpacked native binding and architecture and retry; this does not disable SIM-01. Compare physical ports with Windows Device Manager before and after attaching a known adapter, without opening them. No physical communication is implemented. macOS and Linux packages, signed releases and clean-machine installation are not verified by the local build alone.

## macOS and Linux previews

Build on the target OS and CPU with Node.js 24 and `npm ci`: `npm run dist:mac` produces DMG and ZIP for the native x64 or arm64 host; `npm run dist:linux` produces x64 DEB and AppImage. `npm run dist:deb` and `npm run dist:appimage` build individual Linux targets. Debian metadata needs the actual project URL: set `PORTSCOPE_HOMEPAGE` to its HTTP(S) URL before a local DEB build. GitHub Actions supplies the real repository URL automatically. The generic package maintainer label is not an assertion of an individual's authorship; replace it with verified contact information before distribution. Linux integration uses a desktop entry and the provided icon sizes.

On macOS, open the DMG or extract the ZIP and copy PortScope to Applications; remove it from Applications to uninstall. Unsigned apps may be blocked by Gatekeeper and have not been notarized. On Ubuntu, install a trusted DEB with `sudo apt install ./PortScope-0.1.0-linux-amd64.deb` and remove it with `sudo apt remove portscope`. For AppImage, make the downloaded file executable and run it; delete it to remove that distribution. AppImage may require the distribution's FUSE compatibility package. These installation and removal paths are instructions, not verified results.

Each native host uses its matching `@serialport/bindings-cpp` Node-API prebuild, not the Windows binary. Rebuilding is disabled; if a prebuild is missing or incompatible, configure and validate a native rebuild on that target rather than shipping a different platform's binary. Packaging workflows execute `SerialPort.list()` with Electron against the packaged ASAR and unpacked native binding. This is read-only and does not open a port. `npm run verify:native -- <path-to-app.asar/node_modules/serialport>` performs the same check. The repository owner reported successful previous preview jobs on Windows x64, Ubuntu x64 and both macOS architectures. The update-metadata changes in this revision still require a new native workflow run; that earlier success does not verify the new revision.

Manifests are `release/SHA256SUMS-mac-x64.txt`, `SHA256SUMS-mac-arm64.txt`, and `SHA256SUMS-linux-x64.txt`. Verify on macOS with `shasum -a 256 -c SHA256SUMS-mac-arm64.txt` (substitute x64 as needed), or Linux with `sha256sum -c SHA256SUMS-linux-x64.txt`, from the artifact directory. Windows retains `SHA256SUMS.txt`. Do not treat a checksum as a signature.

For Linux, inspect the device's ownership and groups with `ls -l /dev/ttyUSB* /dev/ttyACM*` and `id`; distribution policies may grant access through groups such as `dialout`. Ask the system administrator to apply the local policy and reconnect or log in again if necessary. PortScope never changes group membership, udev rules, permissions or drivers. Discovery may be incomplete even when a port cannot be opened; physical communication remains disabled.

macOS hardened-runtime configuration is prepared for a future signing process, but previews explicitly disable identity discovery and signing. Distribution outside a trusted local environment requires a real Apple Developer ID Application certificate, secure private key access, hardened-runtime entitlements appropriate to the final app, Apple notarization credentials, notarization and stapling, and verification on a clean macOS system. No certificate, notarization, or signed build is supplied here. Windows signing similarly requires a separate reviewed pipeline.

Run `npm.cmd audit` and `npm.cmd audit --omit=dev` against the current lockfile when reviewing dependencies. Record production and development findings separately in the implementation verification report; historical advisory counts do not describe a changed dependency tree. The Phase 7 review includes updater/semantic-version dependencies and archive/glob packages in build tooling. Apply only reviewed compatible updates or narrowly scoped overrides and rerun the regression suite and packaging checks. Do not use `npm audit fix --force` or delete the lockfile. npm audit does not assess every Electron or operating-system component, and a clean report alone does not establish a secure release pipeline. Use isolated build runners, trusted inputs and least-privilege credentials.
