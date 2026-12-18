# Windows packaging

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
Get-FileHash -Algorithm SHA256 .\release\PortScope-0.1.0-x64-setup.exe
Get-FileHash -Algorithm SHA256 .\release\PortScope-0.1.0-x64-portable.exe
Get-Content .\release\SHA256SUMS.txt
```

Compare each `Get-FileHash` value to the matching line in `SHA256SUMS.txt`. Obtain the expected checksum through a trusted channel; a checksum accompanying a file can itself be replaced. The output directory is `release/`: `win-unpacked/` holds the unpacked application; the installer and portable executable have `setup` and `portable` suffixes. The scripts build the Electron Vite output first, do not publish, and suppress signing credential discovery for local unsigned builds. `smoke:packaged` starts the unpacked executable with a temporary isolated test profile under `release/` and uses a local debugging connection only for the test. It requires a desktop session and real read-only discovery to succeed.

## Packaging architecture and native modules

electron-builder packages `out/` and production dependencies into ASAR and unpacks `.node` native bindings. The bundled `@serialport/bindings-cpp` includes a Windows x64 Node-API 8 prebuild. Rebuilding is disabled for this x64 preview because this prebuild is used; the packaged smoke test verifies that discovery can load it under the packaged Electron runtime. If the serialport version, architecture or Electron runtime changes, repeat the packaged discovery check and rebuild with appropriate Python and Visual C++ tools if the prebuild is unavailable or incompatible. Never open a physical port as part of discovery. The simulator stays available if the native module fails.

## Install and uninstall

Run the unsigned setup executable, choose a per-user installation directory and follow the assisted installer. A desktop shortcut may be selected; the Start menu shortcut is installed. The installer can offer to launch the application at completion. Uninstall through Windows Settings → Apps or the Start menu uninstaller. User preferences are not explicitly deleted by the installer configuration. The portable executable runs without installing. Windows may warn that an unsigned publisher is unknown. Installation and uninstallation should be verified on a clean Windows machine before distribution.

## Future signing

Release signing requires an appropriate code-signing certificate and private-key access (prefer a hardware-backed or managed signing service), secure storage and restricted access in CI, and a trusted timestamp service. Configure the signing service or electron-builder's documented `CSC_LINK`/`CSC_KEY_PASSWORD` or Windows-specific equivalents only in a controlled release pipeline; never commit a certificate, private key or password. The local preview wrapper intentionally removes these variables and disables identity discovery, so it does not sign. A separate reviewed release workflow must explicitly enable signing and supply the correct certificate and RFC 3161 timestamp configuration. Validate the final installer and executable with `Get-AuthenticodeSignature` and verify the timestamp and trust chain on a clean Windows system. Set up secret protection, access controls and audit logging in CI before release. This project does not currently provide a signed-release pipeline.

## Troubleshooting and limits

If packaging cannot download Electron or NSIS, check network access and proxy configuration; repeat the command rather than copying unknown binaries. If discovery reports an error, verify the unpacked native binding and architecture and retry; this does not disable SIM-01. Compare physical ports with Windows Device Manager before and after attaching a known adapter, without opening them. No physical communication is implemented. macOS and Linux packages, signed releases and clean-machine installation are not verified by the local build alone.
