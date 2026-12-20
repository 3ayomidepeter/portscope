# PortScope

An AI-assisted Electron prototype for simulated device sessions and read-only serial port discovery. Discovery never opens a port or sends bytes. Application updates have a real main-process provider, explicit download/cancellation controls and isolated local integration tests. Production downloads and installation remain disabled pending trusted signing and release infrastructure. Physical communication and USB control transfers remain unavailable.

## Run

Use Node.js 24 and npm. In PowerShell, use `npm.cmd` in place of `npm` if script execution is restricted.

```text
npm ci
npm run dev       # Electron development mode
npm start         # build and launch Electron
npm run preview   # browser-only simulator preview
npm test
npm run typecheck
npm run build
npm run smoke     # builds, then runs the Electron walkthrough
npm run pack:win  # unpacked Windows x64 preview
npm run dist:win  # unsigned NSIS installer
npm run dist:portable # unsigned portable executable
npm run dist:windows # unsigned installer and portable, with a shared checksum manifest
npm run dist:mac   # unsigned DMG and ZIP, on macOS x64 or arm64
npm run dist:linux # DEB and AppImage, on Linux x64
npm run dist:deb   # Debian package only
npm run dist:appimage # AppImage only
```

The browser preview is labeled Simulator and cannot discover hardware. The Electron smoke test needs a desktop session and attempts real port enumeration; a retryable discovery failure is reported separately. No test opens physical ports.

See [PACKAGING.md](./PACKAGING.md) for platform prerequisites, `npm run smoke:packaged`, SHA-256 checks, installation and signing prerequisites. See [CI_CD.md](./CI_CD.md) for workflow triggers and artifacts. Preview artifacts are unsigned and are not published. The repository owner reported successful earlier Package previews jobs on Windows x64, Ubuntu x64, macOS Intel x64 and macOS Apple Silicon arm64. Current local verification results are recorded in [RELEASE_READINESS.md](./RELEASE_READINESS.md); [PHASE_7_REPORT.md](./PHASE_7_REPORT.md) retains the historical Phase 7 evidence. This revision has not been run in GitHub Actions or on native macOS/Linux hosts during this task.

## Architecture

`src/main` owns IPC, simulator sessions and read-only discovery; the native serialport module is loaded lazily and is external to renderer bundles. `src/preload` exposes typed simulator actions, commands, settings and port listing. Main validates the requesting frame and arguments. React in `src/renderer` uses those methods; `src/shared` contains contracts and simulator logic. In a browser the renderer uses a local simulator only. Discovery filters metadata, deduplicates paths and coalesces concurrent calls. Failed refreshes retain stale results. UI strings are rendered as text. Simulator logs stay local, contain no physical identifiers and are limited to 500 entries.

To follow a click: React invokes the preload method, preload invokes the specific IPC channel, main validates the request and calls its simulator or discovery service, then returns the result for React to render. Context isolation and sandboxing are enabled, Node integration is disabled and navigation is restricted.

On desktop, PortScope starts a read-only discovery refresh at launch; Refresh devices retries it. The sidebar collapse preference and theme are stored locally. The console can be collapsed and resized by dragging its top edge or focusing the resize separator and pressing the up/down arrow keys. Console filtering and copying operate on the visible events.

Connect SIM-01 to use the simulator command input. Supported commands are PING, VERSION, STATUS, HELP, INFO, ECHO followed by text, and UPTIME. Enter sends; the up/down arrows recall command history. ASCII/hex changes the display of retained traffic. Byte counters cover terminal UTF-8 payloads, excluding line endings and quick actions. Pause freezes the displayed snapshot while bounded logging continues. Simulation settings apply on the next connection and can simulate latency, fragments, combined replies, timeout, disconnect and connection failure. Physical serial settings are preparation only: there is no physical connect or send operation. See [ARCHITECTURE.md](./ARCHITECTURE.md) for the actual pipeline and fixture prerequisites.

## Manual check

Connect SIM-01, read version, ping, simulate unplug and reconnect; firmware remains blank until read again. Refresh physical devices and compare COM paths against Windows Device Manager under **Ports (COM & LPT)** before and after attaching a known adapter. Redact identifiers before sharing evidence. Enumeration does not prove that a port can be opened. Metadata varies by driver and platform. Physical attachment/hotplug testing and current-revision native macOS/Linux execution remain unverified here; no signed package has been built.

## Application updates

Settings shows the installed version, platform, architecture, update availability, release notes, progress and startup-check preference. Supported packaged formats check only the fixed official GitHub feed. Portable, unpacked and Debian packages use manual updates. Downloads require consent; installation requires main-process confirmation and no active device session. Production downloads/installations remain disabled until trusted signing requirements are satisfied. Development update simulation never installs files. The separate device simulator remains available in packaged applications.

See [UPDATES.md](./UPDATES.md) for platform/security behavior and [END_TO_END_TESTING.md](./END_TO_END_TESTING.md) for real localhost testing:

```powershell
npm.cmd run test:updates:build       # isolated unsigned 0.1.0 and 0.1.1 NSIS fixtures
npm.cmd run test:updates:integration # real metadata, downloads, integrity and IPC tests
```

Run resource-intensive commands sequentially. These tests never install an update; an unmodified NSIS updater must reject the unsigned fixture's publisher signature. Signed installation requires external signing credentials and a trusted release process. No local command publishes a release.

See [PHASE_7_REPORT.md](./PHASE_7_REPORT.md) for requirement coverage, completed command results, generated artifacts, dependency findings and remaining verification limits. Implemented test infrastructure is distinguished from executed integration tests and signed installation.

## Signing readiness

[SIGNING.md](./SIGNING.md) audits the installed toolchain, credential handling, publisher verification and certificate renewal. [RELEASE_READINESS.md](./RELEASE_READINESS.md) records current evidence and the remaining signed-upgrade acceptance gates.

`npm.cmd run release:win` and `npm run release:mac` are separate signed-candidate commands: they require legitimate credentials, fail closed when prerequisites or signature checks fail, and never publish. Existing `dist:*` commands remain unsigned previews. Production update installation stays disabled. The disposable Windows signing lab is separate from production and must not run against host trust stores; a prepared lab is not evidence of a successful installed upgrade.
