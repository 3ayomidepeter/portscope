# Operating-system virtual serial integration

Phase 9E adds a Linux-only integration fixture, separate from the production application's read-only hardware policy. It uses real PySerial and the installed `serialport` native binding. It does not use TCP, mocked serial bindings, Windows virtual serial drivers or physical devices. Native Linux execution must be recorded separately from tests collected/skipped on Windows.

## Architecture and endpoint ownership

```text
Node test or isolated Electron test window
  → ConnectionManager → LineSession → SerialTransport
  → injected native SerialPort factory → @serialport/bindings-cpp
  → newly allocated application PTY slave
  ↔ bounded relay between two PTY masters
  → newly allocated emulator PTY slave → PySerial
  → shared RequestProcessor → Python device model and fault simulation
```

[The Python harness](./emulator/portscope_emulator/virtual_serial.py) uses `pty.openpty()` twice, sets raw terminal behavior, and relays bytes using asyncio readiness notifications. It retains at most 4 KiB per direction and applies backpressure. The kernel allocates both endpoint names dynamically. No argument selects an existing device path. Python holds both master descriptors and the initial slave descriptors until shutdown; PySerial and PortScope open separate slaves.

[The Node process helper](./scripts/python-serial.cjs) starts that exact repository module with a random ownership challenge. It validates the child PID, returned challenge, protocol, serial settings, distinct canonical character-device paths and each PTY master’s `/proc/<child-pid>/fdinfo/<master-fd>` `tty-index`. An in-memory ownership record cannot be supplied by a caller. The [native factory](./scripts/serial-fixture.ts) rechecks the owned application endpoint immediately before opening it. Path syntax alone is not authorization. Child exit or shutdown revokes the fixture. A same-user malicious process is outside this development test boundary; run untrusted code only on an isolated runner.

`new SerialTransport()` still fails closed. Only this test entry injects the real serial factory. Production main, preload and React have no fixture endpoint, path override or serial communication enablement. Test helpers, compiled test application and logs are outside the packaged `out/` tree. Browser and normal Electron application behavior remain unchanged.

The adapter uses `autoOpen: false`, tracks the current handle, cancels pending operations on disconnect, rejects old callbacks and detaches its listeners after native close. The manager waits for in-flight cleanup before a replacement session can open. No command is automatically resent. Native calls already in progress must settle before their handles can be released.

## Protocol, settings and faults

Both emulator transports use the [same protocol and device model](./emulator/README.md): newline-delimited UTF-8, optional CRLF input, a 2048-byte request bound, and PING, VERSION, STATUS, INFO, ECHO, UPTIME and HELP. VERSION returns `FW 1.0.0`; ECHO preserves a unique payload for origin verification. Unknown/malformed/oversized requests have documented error responses. No received command executes an OS operation.

The fixture defaults to 115200 baud, 8 data bits, one stop bit, no parity or flow control. The Python serial harness validates configurable baud rate, data bits, stop bits, parity and flow control; the automated Node factory deliberately pins the known fixture settings. PTYs do not simulate physical baud timing, electrical signaling, modem control lines or driver-specific UART behavior. Unsupported settings can fail at the OS/PySerial layer rather than being silently emulated.

Existing delay, fragmentation, timeout, disconnect and invalid UTF-8 faults run through the shared Python response writer. Tests observe actual native RX chunks and independently traced Python writes. The line session resolves one response and discards unsolicited extra lines; it does not represent multiple messages as separate terminal responses.

**Serial timeout boundary:** LF replies carry no transaction ID. Closing/reopening a serial endpoint cannot prove that a delayed device response belongs to a new request. A timed-out session is invalidated and closed. Tests verify that a real late response cannot update that retired session, then use the fixture’s explicit out-of-band `RESET` to cancel old work and flush the PTY queues before reconnecting. RESET is a private stdin test control, not a device command or production recovery capability. Replacing the entire fixture also establishes a new boundary. This behavior must not be generalized to undocumented physical devices.

Byte totals in the native test session are cumulative for that session object: TX counts bytes accepted by successful native write callbacks; RX counts all received native payload bytes, including LF, fragments and invalid/unsolicited bytes. Cancelled or failed writes do not increment TX. These totals exclude UART framing, signaling and kernel/transport overhead and do not prove peer receipt. A new session object starts at zero. Existing simulator and TCP UI counter semantics are unchanged.

## Local Linux reproduction

Use a native Linux desktop or disposable Linux VM with Node.js 24, Python 3.13, an accessible `/dev/pts` mount and `/proc` descriptor information. Install normal Electron GUI libraries/Xvfb through your environment setup if needed. No `socat`, driver installation, serial-group membership, root device access or changes to `/dev` permissions are needed.

From the repository root, run sequentially:

```bash
npm ci
python3.13 -m venv .venv
.venv/bin/python -m pip install -r emulator/requirements.txt
.venv/bin/python -m pip check
export PORTSCOPE_TEST_PYTHON="$PWD/.venv/bin/python"
test -x "$PORTSCOPE_TEST_PYTHON"
"$PORTSCOPE_TEST_PYTHON" --version
"$PORTSCOPE_TEST_PYTHON" -c "import serial, pytest"
.venv/bin/python -m pytest emulator/tests -q
npm run test:serial:config
npm run typecheck
npm run test:serial:integration
xvfb-run -a npm run smoke:serial
```

The Python tests create/close their own PTYs. The TypeScript suite starts independent Python processes and exercises the real adapter with every protocol command, UTF-8 fragments, combined/multiple chunks, suppressed replies, late replies, cancellation, port closure, termination, reconnect, listener cleanup and byte totals. Linux runs must execute the real tests: missing PySerial, native bindings, PTY support or ownership evidence is a failure, not a mock fallback or skip.

The dedicated [ESM Vitest configuration](./vitest.serial.config.mts) uses `pool: 'forks'`, one worker, no file parallelism, isolation and the Node environment. It does not inherit the other test configurations. Worker threads triggered a Linux native `Poller::onData` / `napi_open_handle_scope` V8 locking abort with delayed PTY replies in the reported Node 24 / SerialPort 13 reproduction. Both the suite and native fixture enforce `isMainThread`; do not override the pool with `threads`. The `.mts` extension explicitly selects ESM without changing the application's package module type. Configuration tests import the actual configuration and verify its npm/workflow entry points.

All ten original Linux scenarios remain, plus a delayed-response regression performing three connection/read/disposal cycles through real native bindings. A separate main-thread assertion also runs on Windows. Native cleanup assertions run before fixture disposal: the stream must finish opening/closing, its binding must be closed with a null file descriptor, and stream/poller listeners must be cleared. The installed Linux binding stops and destroys its poller before resolving close; it exposes no separate destruction flag. Diagnostic JSON includes process ID, thread ID and `isMainThread` for runner evidence.

`smoke:serial` builds only the isolated test entry and opens a sandboxed Electron fixture window. Its narrow preload/validated IPC accepts connect, disconnect, known commands and status, never a path. The walkthrough sends all seven commands via controls, confirms replies against Python traces, checks byte counts, stops Python, observes native loss in the window, starts a new fixture, reconnects and verifies orderly cleanup. This verifies the real Electron ABI and production communication classes, but **does not add physical serial controls to the normal React UI**. The usual built-in simulator/TCP UI walkthroughs remain separate.

The [smoke builder](./scripts/build-serial-smoke.cjs) externalizes the Python process helpers before Vite's resolver runs and retains their absolute source paths. Bundling these CommonJS helpers would change `__dirname` to the output directory and incorrectly relocate both `.venv` lookup and the Python emulator working directory. The test bundle is local to its checkout and must be rebuilt after moving the checkout. Configuration regression tests compile the actual entry in memory, verify its external helper imports, and check repository-default, explicitly selected and missing interpreter paths without opening a port. The workflow writes `PORTSCOPE_TEST_PYTHON=$GITHUB_WORKSPACE/.venv/bin/python` to `GITHUB_ENV`; later steps, npm, Xvfb and Electron inherit it. An executable/version/dependency preflight runs before Electron. Missing environments still fail, with the attempted interpreter path in the diagnostic.

For an interactive Python-side fixture demonstration:

```bash
cd emulator
../.venv/bin/python -m portscope_emulator.virtual_serial \
  --token manual-virtual-serial-test --control-stdin --trace-requests \
  --baud-rate 115200 --data-bits 8 --stop-bits 1 --parity none --flow-control none
```

The ready JSON names only freshly allocated PTYs. Enter `RESET` or `SHUTDOWN` on stdin; Ctrl+C and stdin EOF also stop the process. This standalone command does not enable a production PortScope connection. Prefer the automated tests for a complete connection/response demonstration. Do not substitute COM3, COM13 or an existing `/dev/tty*` device.

## GitHub Actions

[Linux virtual serial integration](./.github/workflows/serial-integration.yml) runs on pull requests, pushes to main and manual dispatch. Its dedicated Ubuntu 24.04 job configures Node 24/Python 3.13, installs the lockfile and pinned Python requirements in `.venv`, and runs Python, TypeScript and native integration checks sequentially. It then uses the existing GitHub-hosted-only [sandbox preparation](./scripts/ci-linux-sandbox.sh) before the first Electron execution, retaining `xvfb-run`, sandboxing and failure propagation. Existing CI and packaging workflows are unchanged.

To trigger it after this revision is made available on GitHub by the repository owner: Actions → **Linux virtual serial integration** → **Run workflow** → select the branch. This task does not push or dispatch a remote workflow. A configuration validation pass is not a completed Actions run.

On failure, the job uploads `test-results/serial-integration/` under a unique run/attempt artifact name for seven days. This contains bounded Python traces, native diagnostics, pytest XML and Electron evidence/errors when those stages ran. They contain only generated fixture payloads and ephemeral endpoints; do not add secrets. Successful local logs remain in that ignored directory. Test build output is excluded from normal packaging because it is outside `out/`.

## Cleanup and limitations

Disconnect cancels pending requests and awaits the native close; the fixture awaits serial reader/writer tasks, closes PySerial, removes relay readiness callbacks, and closes all four PTY descriptors. Parent shutdown requests graceful child exit and waits for the actual exit code. EOF handles parent loss. The termination scenario sends SIGTERM only to the child it created; forced killing is not a substitute for cleanup success. RESET drains both directions before acknowledging a new generation.

Windows can run protocol, configuration, adapter lifecycle and USB normalization tests. Its seven Python PTY cases and twelve native serial integration cases (including binary firmware recovery) explicitly skip; the main-thread assertion executes, and the Electron serial command reports Linux required. No genuine Linux serial exchange or Electron PTY walkthrough can be claimed from those Windows results. The integration entry can be compiled on Windows with `node scripts/build-serial-smoke.cjs --build-only` without opening a device.

This harness does not verify a physical UART, USB control transfer, serial electrical timing, Windows/macOS serial communication or modem commands. The Samsung phone remains read-only. Passing the Linux job is required evidence before claiming the OS serial integration has actually executed.

## Binary emulator firmware coverage (Phases 9F and 9G)

The existing native suite now also generates inert `.psfw` files, transfers firmware 1.1.0 through the actual owned PTY/SerialPort binding, compares the stored payload byte-for-byte, and verifies the text VERSION response. A second transfer to 1.2.0 stops the independent Python process after a partial confirmed checkpoint, allocates replacement PTYs using the same persistent emulator directory, and resumes only the matching package/device identity before checking the resulting version and bytes. Native stream and poller cleanup is asserted before replacing or disposing a fixture.

Binary traffic uses the dedicated main-process firmware service and correlated binary frame session over the same injected native transport factory. Text commands retain ConnectionManager and LineSession. Read boundaries are never treated as frame boundaries. The fixture accepts `--firmware-dir` solely for inert local persistence; it still cannot accept a caller-provided serial endpoint. See [the firmware protocol](./FIRMWARE_PROTOCOL.md) and [recovery procedures](./FIRMWARE_RECOVERY.md).

The workflow also runs `npm run test:firmware:integration` sequentially before the native suite. This separate acceptance suite uses real independent Python processes over localhost TCP and actual generated package files, including abrupt Python and application-service process restart. Its Node process restart evidence is distinct from restarting the actual Electron application. It does not replace native serial coverage. Files and bounded acceptance evidence remain under ignored `test-results/firmware/`; the workflow's normal failure log includes the firmware command output.

Run the existing `npm run test:serial:integration` command on Linux for the added native binary scenario. The working single-fork configuration, main-thread guard, Python interpreter export/preflight, externalized process helpers and sandboxed Electron serial walkthrough remain required. The added Linux binary scenario is collected but skipped on Windows; configuration, compilation, and TCP results cannot establish that it ran on Linux.

## Original Phase 9E local verification record

Executed sequentially on Windows with Python 3.13.17, pytest 9.2.0 and PySerial 3.5. `pip check` reported no broken requirements. PySerial was already installed; this phase pins it in the requirements rather than upgrading npm dependencies.

| Command/check | Observed result |
| --- | --- |
| `npm.cmd run test:emulator:python` | Exit 0; 78 passed, seven real Linux PTY cases skipped |
| Focused Vitest native adapter, manager, line session, simulator, TCP service/transport and emulator IPC | Exit 0; 42 passed across seven files |
| Focused Vitest USB discovery/monitor, device monitor and hardware coordinator | Exit 0; 54 passed across four files |
| `npm.cmd run test:emulator:integration` | Exit 0; eight actual independent Python/TCP cases passed, preserving the existing transport |
| `npm.cmd run test:serial:config` | Exit 0; eight workflow YAML/isolation and process-controller unit cases passed |
| `npm.cmd run test:serial:integration` | Exit 0; all ten real Linux serial cases collected and explicitly skipped on Windows; zero serial exchange cases executed |
| `npm.cmd run typecheck` | Exit 0 after correcting new TypeScript diagnostics |
| `node scripts/build-serial-smoke.cjs --build-only` | Exit 0; isolated Electron test entry compiled, without opening a device or launching Electron |

Exact focused Vitest selections:

```powershell
npm.cmd exec -- vitest run --project main src/main/services/injected-serial.test.ts src/main/services/transports.test.ts src/main/services/connection-manager.test.ts src/main/services/line-session.test.ts src/main/services/tcp-transport.test.ts src/main/services/external-emulator.test.ts src/main/ipc/external-emulator.test.ts
npm.cmd exec -- vitest run --project main src/main/services/usb-monitor.test.ts src/main/services/usb-discovery.test.ts src/main/services/device-monitor.test.ts src/main/services/hardware-discovery.test.ts
```

No new GitHub Actions run, native Linux serial exchange, Electron PTY walkthrough or physical device test was executed here. No installer/signing suite was rebuilt or rerun. Existing regression scenarios remain available through their original scripts; this record covers only the focused checks above. The USB fix is supported by code inspection and injected regressions, not a new phone hotplug capture.

API references: [Python 3.13 PTYs](https://docs.python.org/3.13/library/pty.html), [PySerial 3.5 API](https://pyserial.readthedocs.io/en/latest/pyserial_api.html), and the installed `serialport`/`@serialport/stream` declarations and implementation (the public [stream documentation](https://serialport.io/docs/api-stream/) currently labels itself 12.x).
