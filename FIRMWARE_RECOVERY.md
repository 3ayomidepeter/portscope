# Firmware emulator testing and recovery

Use only the independent Python emulator or the test harness's newly allocated Linux PTYs. These instructions do not authorize COM3, COM13, a Samsung modem, physical firmware, USB control transfers or driver changes.

## Local setup

From the repository root on Windows, with the existing Python virtual environment:

```powershell
.venv\Scripts\python.exe -m pip install -r emulator/requirements.txt
npm.cmd run firmware:fixtures
```

Start the explicitly enabled emulator in another terminal:

```powershell
Set-Location emulator
..\.venv\Scripts\python.exe -m portscope_emulator --port 8765 --firmware-dir ../test-results/firmware/manual-device --latency-ms 20
```

Run `npm.cmd run dev`, connect the External Python Emulator at port 8765, and select **Firmware Updates**. The section is labelled development emulator mode and is unavailable in packaged applications. Select a generated `.psfw` file using the native file picker. Review metadata and integrity status, choose a bounded chunk size, then start. Completion means verified *simulated* activation; use the terminal's VERSION command to observe the Python device's new version.

To reproduce interruption, stop Python after roughly 40% confirmed progress. Restart it with the **same firmware directory**, reconnect PortScope, reselect the exact original package if needed, and choose Resume. The persistent emulator UUID, whole-package digest, chunk configuration and device-confirmed offset must match. A new COM/PTY endpoint or TCP port does not establish identity; the persisted UUID does. The main UI only supports localhost TCP; PTY firmware is restricted to automated owned-fixture tests.

## State and recovery rules

The UI proceeds through idle → ready → connecting → transferring → verifying → completed. Errors become error or interrupted depending on whether a recoverable journal exists. Cancel stops the current connection and retains its checkpoint. Resume is explicit and revalidates the file from disk. A PortScope restart reloads its journal but never opens a connection or resends data automatically.

The emulator's checkpoint is authoritative after identity validation. It may be ahead of the client's journal if a durable acknowledgement was lost; it must never be below an already confirmed local offset. Resume rejects different packages, different device identities and mismatched chunk settings. If interruption occurred before BEGIN created a device checkpoint, a matching zero-byte local journal can safely start the same package after identity verification. A lost COMMIT response is reconciled against the emulator's active package digest and version, without retransferring an already activated package.

Cancellation during commit can race an already completed atomic activation. Resume/status reconciliation determines the outcome; cancellation does not roll back a committed version. Interrupted transfers before commit, corrupt chunks, corrupted packages and incompatible packages preserve the previous active version. No payload is ever executed.

Preserve the emulator directory and PortScope journal together while recovering. Corrupt or missing checkpoint files fail closed. To abandon a disposable test environment, stop both applications first and use a new isolated emulator directory and fresh test user-data directory. Do not edit offsets, substitute package digests or delete an active application's state files.

## Automated reproduction

Run sequentially from the repository root:

```powershell
npm.cmd run test:emulator:python
npm.cmd exec -- vitest run --project main src/main/services/firmware.test.ts src/main/ipc/firmware.test.ts
npm.cmd exec -- vitest run --project renderer src/renderer/src/FirmwareUpdates.test.tsx src/renderer/src/App.test.tsx
npm.cmd run test:firmware:integration
npm.cmd run typecheck
npm.cmd run build
node scripts/firmware-smoke.cjs
```

The real-process suite generates actual 262,144-byte binary payloads. It verifies versions, stored bytes, process termination/restart, cancellation, different-package refusal, corruption, compatibility and retained activation. Its service-restart case launches a separate Node process, terminates that process during transfer, and starts a replacement using the same journal. This verifies process-level recovery; the separate Electron walkthrough verifies the desktop UI and actual Electron restart. Consult the current completion report for observed outcomes rather than treating configured test cases as passes.

On Linux, install Python 3.13/PySerial in the repository `.venv`, then:

```bash
export PORTSCOPE_TEST_PYTHON="$PWD/.venv/bin/python"
npm run test:serial:config
npm run test:firmware:integration
npm run test:serial:integration
xvfb-run -a npm run smoke:serial
```

The existing Linux workflow runs firmware acceptance and owned-PTY binary coverage alongside the retained serial cases. It preserves the forked main-thread Vitest pool, absolute Python interpreter export, source-external process helpers and Electron sandbox. Windows cannot execute the Linux PTY cases. No physical serial transport is substituted and no TCP result is described as a native serial result.

Evidence, fixture packages and inert active payloads are kept under ignored `test-results/firmware/`. The Electron walkthrough keeps its profiles, generated files and evidence under `test-results/firmware-electron/`. Normal firmware journals are stored under Electron user data. Test-generated directories and packages must not be included in releases. Production firmware remains disabled pending trusted signatures, authenticated endpoints, a documented physical protocol and an approved fixture.
