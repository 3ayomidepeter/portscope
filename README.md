# PortScope

An AI-assisted Electron prototype for simulated device sessions, an independent Python emulator over localhost TCP, and read-only serial/USB discovery. Discovery never opens a port, claims a USB interface or sends device commands. Application updates have a real main-process provider, explicit download/cancellation controls and isolated local integration tests. Production downloads and installation remain disabled pending trusted signing and release infrastructure. Physical communication and USB control transfers remain unavailable.

## Development emulator firmware transfers

PortScope can stream real, inert binary firmware packages to the explicitly enabled independent Python emulator, verify their digests, simulate activation and resume interrupted transfers. Firmware transfer is development emulator functionality; it is disabled in packaged application builds and for physical devices. Checksums are integrity checks, not signatures. See [the binary protocol](./FIRMWARE_PROTOCOL.md), [recovery/testing instructions](./FIRMWARE_RECOVERY.md) and the [observed acceptance report](./PHASE_9FG_REPORT.md).

Generate isolated fixtures with `npm run firmware:fixtures`; run the eight acceptance scenarios plus binary framing regressions with `npm run test:firmware:integration`. After `npm run build`, run `node scripts/firmware-smoke.cjs` for the actual Electron UI transfer/restart/recovery walkthrough. Linux-only native PTY firmware coverage remains in `npm run test:serial:integration`; Windows TCP results do not verify serial hardware. Generated packages, payloads and profiles remain under ignored `test-results/`.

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
npm run smoke:discovery # builds, then verifies real discovery/UI and simulator recovery only
npm run test:emulator:python # pytest in the existing .venv
npm run test:emulator:integration # separate Python process, real localhost TCP
npm run smoke:emulator # builds, then verifies Python TCP through the Electron UI
npm run test:serial:config # validates workflow YAML and serial test isolation
npm run test:serial:integration # Linux-only real native serialport/PySerial PTYs
npm run smoke:serial # Linux-only isolated Electron virtual serial walkthrough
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

For focused signing-fixture regressions, run `node --test mac-release.test.cjs signing-validation.test.cjs signing-lab.test.cjs`. The fixtures canonicalize only their trusted temporary root before creating artifacts, handling Windows short-name and macOS `/var` aliases. Production artifact validators still reject links and linked parents. The regression uses a real temporary junction/symlink with mocked signing tools; it does not establish actual code-signing or notarization success. Confirm cross-platform results by rerunning the existing GitHub Actions CI matrix.

See [PACKAGING.md](./PACKAGING.md) for platform prerequisites, `npm run smoke:packaged`, SHA-256 checks, installation and signing prerequisites. See [CI_CD.md](./CI_CD.md) for workflow triggers and artifacts. Preview artifacts are unsigned and are not published. The repository owner reported successful earlier Package previews jobs on Windows x64, Ubuntu x64, macOS Intel x64 and macOS Apple Silicon arm64. Current local verification results are recorded in [RELEASE_READINESS.md](./RELEASE_READINESS.md); [PHASE_7_REPORT.md](./PHASE_7_REPORT.md) retains the historical Phase 7 evidence. This revision has not been run in GitHub Actions or on native macOS/Linux hosts during this task.

## Architecture

`src/main` owns IPC, simulator sessions and read-only discovery; the native serialport module is loaded lazily and is external to renderer bundles. `src/preload` exposes typed simulator actions, commands, settings, port listing and disposable device-change subscriptions. Main validates the requesting frame and arguments. React in `src/renderer` uses those methods; `src/shared` contains contracts and simulator logic. In a browser the renderer uses a local simulator only. Discovery filters metadata, deduplicates paths and coalesces concurrent calls. Windows combines SerialPort with fixed, asynchronous `Win32_SerialPort` and `Win32_POTSModem` CIM queries; macOS/Linux use SerialPort for serial enumeration. USB inventory uses separate OS providers described below. A main-process monitor retains uncertain observations when their provider fails, marks them stale, and compares successful snapshots for arrivals, removals and metadata changes. UI strings are rendered as text. Console logs stay local, include hardware event paths but no persistent device identifiers, and are limited to 500 entries.

To follow a click: React invokes the preload method, preload invokes the specific IPC channel, main validates the request and calls its simulator or discovery service, then returns the result for React to render. Context isolation and sandboxing are enabled, Node integration is disabled and navigation is restricted.

On desktop, PortScope starts read-only monitoring at launch; Refresh devices remains available. Windows uses device-change notifications debounced for 500 ms, one settling scan after 1.5 seconds and a 30-second periodic fallback. When notifications are unavailable it checks every 10 seconds; macOS/Linux check every 5 seconds. These intervals start after a scan completes, so scans never overlap. OS query time adds to detection latency. The sidebar collapse preference and theme are stored locally. The console can be collapsed and resized by dragging its top edge or focusing the resize separator and pressing the up/down arrow keys. Console filtering and copying operate on the visible events; choose **Hardware** for timestamped discovery events.

Connect SIM-01 to use the simulator command input. Supported commands are PING, VERSION, STATUS, HELP, INFO, ECHO followed by text, and UPTIME. Enter sends; the up/down arrows recall command history. ASCII/hex changes the display of retained traffic. Byte counters cover terminal UTF-8 payloads, excluding line endings and quick actions. Pause freezes the displayed snapshot while bounded logging continues. Simulation settings apply on the next connection and can simulate latency, fragments, combined replies, timeout, disconnect and connection failure. Physical serial settings are preparation only: there is no physical connect or send operation. See [ARCHITECTURE.md](./ARCHITECTURE.md) for the actual pipeline and fixture prerequisites.

## Manual check

### Independent Python emulator

The TCP emulator runtime uses Python's standard library; the optional Linux virtual serial fixture uses PySerial 3.5. Python 3.13.17, pytest 9.2.0 and PySerial 3.5 are installed in the existing `.venv`; `pip check` reports no broken requirements. The pinned [Python requirements](./emulator/requirements.txt) include both test/serial dependencies; no npm dependency upgrade is required. From the repository root, start TCP in one PowerShell terminal:

```powershell
Set-Location emulator
..\.venv\Scripts\python.exe -m portscope_emulator --port 8765 --trace-requests
```

In another terminal at the repository root run `npm.cmd start`. Select **Python emulator** under **External Emulator**, set **Emulator port** to 8765, then Connect. Ping returns `PONG`; Read version retrieves `FW 1.0.0`; Read device information retrieves the actual Python model's fields. Send `ECHO your-unique-message` in the terminal and compare the received entry with the Python trace. Stop Python using Ctrl+C, confirm connection loss, restart it on the same port and Reconnect. The built-in simulator can remain connected throughout. TCP emulation does not create a serial port or USB device.

Only `127.0.0.1` is permitted; the renderer cannot supply a hostname or executable. Python is started independently, never automatically by the production application. Browser preview cannot use the external emulator. Counters for this transport include all successful socket-write bytes and received socket bytes, including LF and quick actions; a write does not prove receipt by the peer. They reset on each connection attempt and remain visible after loss. Simulator counters retain their existing terminal-payload semantics.

The Python tests and opt-in TypeScript integration suite use dynamically allocated ports. The Electron emulator smoke uses a fresh profile, starts a separate Python process, drives actual UI controls, confirms a unique reply against the Python trace, stops/restarts Python, checks independent simulator recovery and attempts real read-only discovery. Evidence and theme screenshots go under ignored `out/emulator-smoke/`. These tests require the existing `.venv`, or a test-only `PORTSCOPE_TEST_PYTHON` absolute executable path; this variable is never read by the production transport. See [emulator/README.md](./emulator/README.md) for setup, protocol, bounds and fault flags. No emulator is included in installers.

Phase 9D's focused implementation inventory and verification evidence are recorded in [emulator/VERIFICATION.md](./emulator/VERIFICATION.md), including real Python-process communication, Electron UI checks and remaining platform limits.

### Linux virtual serial integration

[SERIAL_INTEGRATION.md](./SERIAL_INTEGRATION.md) documents an independent PySerial backend and a Linux harness that allocates two raw PTYs. The tests use the actual `serialport` native binding through the same connection manager, line session and serial adapter. They never select an existing physical device. TCP remains available unchanged, and normal Electron/React physical communication remains disabled.

On Linux, create `.venv`, install `emulator/requirements.txt`, then run `npm run test:emulator:python`, `npm run test:serial:integration` and `xvfb-run -a npm run smoke:serial` sequentially from the repository root. The [Linux virtual serial workflow](./.github/workflows/serial-integration.yml) configures Python 3.13, persists the absolute virtual-environment interpreter through `GITHUB_ENV`, checks its executability and `serial`/`pytest` imports before Electron, and preserves sandboxing. Locally, use `export PORTSCOPE_TEST_PYTHON="$PWD/.venv/bin/python"` to select that same interpreter explicitly. The native suite uses one isolated process via its [ESM Vitest configuration](./vitest.serial.config.mts), with a main-thread guard and delayed PTY regression; do not override it with a worker-thread pool. The separate Electron test window verifies native serial operation without introducing production serial controls. Test outputs stay under ignored `test-results/serial-integration/`, outside packaged application files.

On Windows the PTY cases explicitly skip; that is not evidence of real serial execution. No Windows virtual drivers, physical COM communication, physical firmware operations or installer builds are involved. Text-command timeout recovery requires resetting/replacing the controlled fixture before reopening: the text protocol without request IDs cannot safely attribute delayed replies merely by reopening a port. The separate binary firmware protocol has correlated request IDs and persistent checkpoints. See the integration guide for byte-counting semantics, cleanup and exact Linux commands.

### Built-in simulator and hardware discovery

Connect SIM-01, read version, ping, simulate unplug and reconnect; firmware remains blank until read again. Refresh physical devices and compare COM paths against Windows Device Manager under **Ports (COM & LPT)** and **Modems** (modem Properties → Modem shows its port). A USB modem can be present in Windows CIM while absent from `SerialPort.list()`. The explorer labels the device category and discovery sources; the inspector shows available VID/PID, OS status and conflicting provider metadata. `OK` is the OS-reported status, not proof that a port is free or can be opened. Redact identifiers before sharing evidence. Metadata varies by driver/platform; no signed package has been built.

For a targeted read-only check on Windows, compare `Get-CimInstance Win32_SerialPort | Select-Object DeviceID,Name,Status` and `Get-CimInstance Win32_POTSModem | Select-Object AttachedTo,Name,Status`. Then run `npm.cmd run smoke:discovery -- --expect-ports=COM3,COM13` **only when those ports are actually attached**; omit the option for other computers. This checks the real main/preload/React path, automatic startup and periodic discovery, unique device rows, metadata, unchanged-event deduplication, both themes and simulator recovery, and saves local screenshots under `out/discovery-smoke/`. It neither opens physical ports nor tests updates/signing. Development changes appear via `npm start`; previously packaged executables are unchanged until explicitly repackaged.

Targeted tests: `npm.cmd exec vitest run src/main/services/discovery.test.ts src/main/services/device-discovery.test.ts src/main/services/windows-cim.test.ts src/main/services/device-monitor.test.ts src/main/services/device-change-source.test.ts src/main/services/device-identity.test.ts src/main/ipc/discovery.test.ts src/renderer/src/App.test.tsx`. All existing test scenarios remain in `npm test`. CIM is limited to 15 seconds and 1 MiB output; restricted WMI access or blocked Windows PowerShell produces a visible warning without treating the failure as unplugging hardware. Native macOS/Linux execution and physical automatic unplug/replug detection remain separate manual checks.

### Samsung automatic monitoring check

1. Run `npm.cmd start`. Confirm COM3 and the Samsung modem's current COM path appear without refreshing. Optionally connect SIM-01 first, then select the modem.
2. Unplug the phone without pressing Refresh. Allow the debounced discovery to complete (or up to the fallback interval plus query time). Its row/count should disappear; the inspector should say **Removed** and show no stale live metadata. The console should retain earlier entries and add one removal event. The simulator connection must remain unchanged.
3. Reconnect the phone, still without refreshing. Its current COM path should appear automatically, once. A **reconnected** event and restored selection require reliable identity evidence; otherwise expect a new **detected** event and select its row. A COM number alone never proves reconnection. A reassigned COM path is handled using the same rule.
4. Refresh manually and confirm there are no duplicate rows or repeated unchanged hardware events. Check the Hardware filter and both themes. Close/reopen the application to confirm monitoring restarts normally.

Private identity evidence stays in main-process memory: a reported USB serial number or Windows' explicit unique-device capability may authorize reconnection, but ambiguous matches cannot. Removed identity records expire after 10 minutes (at most 128). Location-derived PNP IDs alone do not authorize reconnection. Devices unplugged and replugged entirely between successful snapshots may be indistinguishable; the monitor will not invent a removal. No hardware commands, physical connection or driver changes are involved.

Phase 9B local verification: 92 targeted Vitest scenarios and nine legacy simulator/discovery cases passed; after the final conservative identity adjustment, all 19 monitor cases passed again. Type checking and the Electron Vite application build passed. The first `smoke:discovery -- --expect-ports=COM3,COM13` attempt failed because COM13 was absent, confirmed by direct Windows CIM inventory. Without rebuilding, `npm.cmd exec -- electron scripts/discovery-smoke.cjs --expect-ports=COM3` then passed with both COM3 and Samsung COM13 present. The native hook was registered, a scheduled rescan completed without manual refresh or duplicate events, both themes were inspected, the simulator recovered, and normal window closure exited with code 0. Automatic physical unplug/replug and native macOS/Linux monitoring remain unverified. No installers or unrelated signing/update tests were rebuilt or rerun.

### USB inventory and composite devices

**USB devices** lists physical USB parents separately from serial endpoints. Select a USB row for Overview, Descriptors, Interfaces, Serial ports and Drivers tabs. Missing metadata says **Not reported**. Windows reports OS functions/collections, which may not identify every USB interface; function counts are not complete descriptor counts. An associated COM port remains visible in the serial section without being counted as another USB device.

Enumeration runs only in main: Windows uses fixed PnP queries and exact OS parent relationships, Linux uses read-only sysfs attributes, and macOS uses cached I/O Registry properties. Equal VID/PID values never establish a parent relationship or merge independent devices. No extra dependency was installed. Windows bus/address are omitted because PnP address properties do not mean USB device address. macOS bus number, driver details and serial correlation are not currently available. Linux/macOS providers have mocked coverage but have not been executed on native hosts in this phase. See [ARCHITECTURE.md](./ARCHITECTURE.md) for provider bounds and metadata semantics.

USB uses the existing automatic monitoring schedule and manual Refresh action. Failed/partial scans retain uncertain devices with a stale warning. A confirmed parent arrival/removal produces one parent event rather than repeated same-scan events for its serial functions. Removed USB selections clear live fields, retain historical console entries and leave simulator sessions unchanged. Very brief unplug/replug between successful snapshots may be unobservable; location identifiers alone do not prove physical reconnection identity.

USB comparisons normalize ordering, identifier formatting and text. Optional descriptors/driver fields retain their last reported values while the same OS node remains present, so temporarily omitted properties do not produce alternating update events. New explicit values still update the device; complete scans still remove absent interfaces, associations and devices. Confirmed removal clears retained evidence. This is cached evidence, not a claim that an omitted property was freshly re-read; no metadata is invented.

Focused verification:

```powershell
npm.cmd exec vitest run src/main/services/usb-inventory.test.ts src/main/services/usb-discovery.test.ts src/main/services/hardware-discovery.test.ts src/main/services/usb-monitor.test.ts src/renderer/src/App.test.tsx
npm.cmd run typecheck
npm.cmd run smoke:discovery -- --expect-ports=COM3,COM13 --expect-usb=04E8:6860:COM13
```

The optional expectations above apply only to the connected Samsung fixture, not production discovery logic. Omit them for other computers. The smoke builds the application (no installer), exercises actual OS discovery, verifies the USB-parent/COM association through preload and React, checks all USB tabs and both themes, confirms automatic rescanning while the simulator remains connected, and closes normally. Screenshots stay locally under `out/discovery-smoke/`.

Manual hardware check: start the app, connect SIM-01, select the Samsung USB parent, and verify its associated modem COM path against Device Manager. Unplug/reconnect without Refresh; check one parent row and event per observed change, accurate separate USB/serial counts, cleared removed-device fields and an uninterrupted simulator. Inspect both themes and the Hardware log filter. Phase 9B's serial arrival/removal behavior was physically verified by the repository owner; Phase 9C USB parent hotplug is a separate manual check. No USB debugging, driver changes or commands to the phone are needed.

Phase 9C local verification: **150 focused tests passed** (98 existing discovery/IPC/UI scenarios including new USB component cases, plus 52 USB/provider/coordinator/monitor cases). Type checking, the Electron Vite build, and `smoke:discovery -- --expect-ports=COM3,COM13 --expect-usb=04E8:6860:COM13` completed with exit 0. Real Windows inventory and the React inspector showed four USB parents and two serial endpoints. Samsung `04E8:6860`, revision `0414`, mapped to COM13 using its exact modem/PnP ancestry. Reported function evidence included modem interface 1 / class `02` / subclass `02` / protocol `01`, and MTP function interface 0 / class `06` / subclass `01` / protocol `01`. Samsung parent/modem driver version `2.21.4.0` was reported. Parent device class, bus number and device address were unavailable and remained unreported. The scheduled rescan preserved revision 1 with zero duplicate notifications while the simulator stayed connected; simulator recovery, both themes and normal shutdown passed. Initial real runs exposed an overly broad property query reaching its deadline; detailed lookups were restricted to USB ancestry and the final walkthrough passed without increasing deadlines. Physical USB unplug/replug, native macOS/Linux execution and installer packaging were not performed in this phase.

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
