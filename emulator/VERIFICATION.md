# Phase 9D completion evidence

Verified locally on Windows on 21 December 2026. The emulator models a device; the communication between Python and Electron is real localhost TCP. These results do not establish physical serial or USB communication.

## Implementation

The production path is React → typed preload → validated main-process IPC → ExternalEmulatorService → ConnectionManager → LineSession → TcpTransport → independent Python process. The existing simulator has its own manager and remains connected independently. Only literal `127.0.0.1` is allowed; there is no renderer-selected host, executable or shell command. Physical communication remains disabled.

Python provides the documented commands and deterministic device metadata, bounded UTF-8 framing, graceful shutdown, delayed/fragmented responses, timeout, disconnection and invalid-response faults. Electron provides explicit port selection, connect/disconnect/reconnect, PING/VERSION/INFO, real terminal responses, separate command history, session duration, wire counters, errors and disposable notifications. Browser preview does not emulate an external TCP connection.

Environment checks returned Python **3.13.17**, pytest **9.2.0**, and `pip check` reported no broken requirements. The existing pyserial 3.5 package is unused. No dependencies were installed or upgraded, and the npm lockfile was unchanged. Existing Git ignores cover `.venv`, Python bytecode/caches, pytest caches and ignored `out/` evidence.

## Final verification results

Resource-intensive checks ran sequentially. All commands below completed; no running command is counted as a success.

| Check | Final result |
| --- | --- |
| `.\.venv\Scripts\python.exe -m pytest emulator/tests -q` | Exit 0; **56 passed**, 8.70 seconds |
| Focused engine/IPC Vitest command below | Exit 0; **36 passed** |
| Focused React/monitor Vitest command below | Exit 0; **73 passed**, including all **37 React scenarios** |
| `npm.cmd run test:emulator:integration` | Exit 0; **8 passed**, 13.87 seconds on the final run |
| `node --test device.test.js serial-discovery.test.js discovery-ui.test.js` | Exit 0; **9 passed** |
| `npm.cmd run typecheck` | Exit 0, including the new integration configuration and tests |
| Electron Vite build inside `npm.cmd run smoke:emulator` | Build stage completed successfully; main, preload and renderer generated. The first subsequent walkthrough failed on OS discovery as noted below. |
| `npm.cmd exec -- electron scripts/emulator-smoke.cjs` | Final exit 0; complete real Electron/Python walkthrough and normal window shutdown |
| `git diff --check` | Exit 0; Git reports its existing Windows LF/CRLF conversion notices |

There are **109 passing focused TypeScript unit/component cases**, plus **8 real TCP integration cases**, **56 Python cases** and **9 legacy JavaScript cases** in these checks. This is a targeted verification count, not the total repository test count. Unrelated signing/update/packaging suites were deliberately not run, and no installers were rebuilt.

Exact focused commands, from the repository root:

```powershell
npm.cmd exec vitest run src/main/services/tcp-transport.test.ts src/main/services/external-emulator.test.ts src/main/ipc/external-emulator.test.ts src/main/services/connection-manager.test.ts src/main/services/line-session.test.ts src/main/services/transports.test.ts src/main/ipc/discovery.test.ts
npm.cmd exec vitest run src/renderer/src/App.test.tsx src/main/services/device-monitor.test.ts src/main/services/hardware-discovery.test.ts src/main/services/usb-monitor.test.ts
```

The real integration cases cover every protocol command, firmware and information retrieval, unique Unicode ECHO origin, exact wire counts, fragmented multibyte UTF-8, refusal, timeout, a delayed old response while reconnecting to the same Python process, pending cancellation, invalid UTF-8, independent process restart, duplicate prevention and cleanup. Mocked tests additionally inspect listener/timer removal, IPC rejection and state transitions. They do not replace real TCP tests.

## Electron evidence

The final walkthrough used compiled local renderer assets (`file:`), enabled sandboxing/context isolation and disabled renderer Node integration. It drove the actual UI controls rather than fabricating renderer responses.

- First Python process: **PID 11560**, listening on **127.0.0.1:65102**.
- `PING` displayed `PONG`; `VERSION` displayed `FW 1.0.0`; `INFO` populated the actual Python metadata.
- Unique ECHO marker: `electron-python-9de27c34-52ce-4e24-af02-256a20c63455`. Both the Python process trace and the received Electron console entry contained the marker.
- Initial command sequence measured **TX 76 bytes / RX 177 bytes**, including LF and quick actions.
- Python exited with code 0; the UI detected connection loss and disabled sending. The simulator stayed connected and answered PING.
- A separate restarted Python process, **PID 2224**, reused the same port. Explicit reconnection succeeded, the previous firmware value was cleared, and the new process answered PING.
- Startup and manual discovery succeeded: all three serial sources reported `ok`, with **one serial port and three USB devices**, without duplicate entries. No physical handles were opened.
- Built-in simulator unplug/reconnection/disconnection remained functional. External disconnect, Python shutdown and normal Electron window closure completed successfully.
- Dark and light screenshots were captured and visually inspected. Inspector fields intentionally remain unqueried in these screenshots after reconnecting: old metadata was cleared.

Local evidence is under ignored [out/emulator-smoke/](../out/emulator-smoke/): `evidence.json`, `dark.png` and `light.png`. The smoke runs as an Electron script, so its displayed application version comes from the harness's Electron executable; it is not a packaged-version verification.

## Timing failures and limits

Before changes, three existing React cases failed on waits/timeouts. A later run exposed another resolved-discovery query race. Those scenarios remain intact: tests now settle resolved mocks using async `act()` and scope device queries to the explorer; the bounded-log burst still processes all snapshots/assertions. No test timeout was raised and no scenario was removed.

Earlier real runs encountered existing Windows CIM/USB discovery deadlines, and one TCP rerun hit Python startup deadlines. Later checks passed with the same deadlines. No lingering PortScope/Python test processes were found. This does not establish the OS-level cause of timing variability; discovery failure/retry remains meaningful behavior to check on a heavily loaded machine.

The screenshot harness initially captured a stale frame, then stalled on animation-frame waits. It now brings the window forward, waits for DOM theme state, and verifies a different rendered image before accepting the light capture. The final complete run passed without extending its 90-second watchdog.

Native macOS/Linux execution is unverified. Python must be launched separately and is not bundled with installers. Loopback traffic is unauthenticated: this is a local development fixture, not a remote-control protocol. There are no physical serial commands, USB transfers, firmware operations, driver changes, release publishing or Git pushes in this phase.

## Files created and modified

Created:

- Python package: [__init__.py](./portscope_emulator/__init__.py), [__main__.py](./portscope_emulator/__main__.py), [server.py](./portscope_emulator/server.py), [protocol.py](./portscope_emulator/protocol.py), [device.py](./portscope_emulator/device.py), [faults.py](./portscope_emulator/faults.py), [config.py](./portscope_emulator/config.py).
- Python tests/tooling: [conftest.py](./tests/conftest.py), [test_protocol.py](./tests/test_protocol.py), [test_server.py](./tests/test_server.py), [requirements.txt](./requirements.txt), [README.md](./README.md), this report.
- Main engine/API: [tcp-transport.ts](../src/main/services/tcp-transport.ts), [external-emulator.ts](../src/main/services/external-emulator.ts), [emulator contract](../src/shared/contracts/emulator.ts), [emulator IPC](../src/main/ipc/external-emulator.ts).
- Engine tests: [transport tests](../src/main/services/tcp-transport.test.ts), [service tests](../src/main/services/external-emulator.test.ts), [IPC tests](../src/main/ipc/external-emulator.test.ts), [real TCP integration](../src/main/services/tcp-python.integration.ts).
- Renderer: [ExternalEmulatorInspector.tsx](../src/renderer/src/ExternalEmulatorInspector.tsx), [useExternalEmulator.ts](../src/renderer/src/hooks/useExternalEmulator.ts).
- Harnesses: [python-emulator.cjs](../scripts/python-emulator.cjs), [helper declarations](../scripts/python-emulator.d.cts), [run-python-tests.cjs](../scripts/run-python-tests.cjs), [emulator-smoke.cjs](../scripts/emulator-smoke.cjs), [vitest.emulator.config.ts](../vitest.emulator.config.ts).

Modified for Phase 9D:

- [Main entry](../src/main/index.ts), [preload](../src/preload/index.ts), [shared API contract](../src/shared/contracts/index.ts).
- [ConnectionManager](../src/main/services/connection-manager.ts) and [its tests](../src/main/services/connection-manager.test.ts); [LineSession](../src/main/services/line-session.ts) and [its tests](../src/main/services/line-session.test.ts).
- [App.tsx](../src/renderer/src/App.tsx), [App.test.tsx](../src/renderer/src/App.test.tsx), [workspace.css](../src/renderer/src/styles/workspace.css).
- [package.json](../package.json), [tsconfig.json](../tsconfig.json), [README.md](../README.md), [ARCHITECTURE.md](../ARCHITECTURE.md).

Earlier uncommitted discovery/USB changes were preserved. Existing ignore rules were verified rather than replacing unrelated edits.

For exact manual launch commands, protocol/fault options and troubleshooting, use [the emulator README](./README.md).
