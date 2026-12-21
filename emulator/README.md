# PortScope Python device emulator

This independent Python application emulates **PortScope Test Device / EMU-001** over localhost TCP or an isolated Linux virtual serial fixture. Both transports use the same protocol, device state and fault processor. It does not import Electron, access USB, install drivers or execute received shell commands. The serial CLI allocates its own PTYs and accepts no physical device path. It is an AI-assisted development fixture, not physical-device validation.

## Development firmware mode

Firmware transfer is disabled unless the emulator is started with an explicit `--firmware-dir`. This mode stores **inert, unsigned development data**; it never executes a payload or flashes hardware. A persistent UUID replaces `EMU-001` in this mode, and VERSION/INFO report the persisted active emulated firmware version. Ordinary launches retain the existing stateless text behavior.

From the repository root in PowerShell:

```powershell
Set-Location emulator
..\.venv\Scripts\python.exe -m portscope_emulator.firmware_fixtures --output ../test-results/firmware/packages --size 262144
..\.venv\Scripts\python.exe -m portscope_emulator --port 8765 --firmware-dir ../test-results/firmware/device --latency-ms 20
```

The generator creates `firmware-1.0.0.psfw`, `firmware-1.1.0.psfw`, `firmware-1.2.0.psfw`, `firmware-corrupted.psfw` and `firmware-incompatible.psfw`. Payloads contain deterministic binary test patterns, including NUL and framing-marker bytes. SHA-256 detects accidental or malicious corruption; it does **not** authenticate a publisher. Non-development modes and signature formats without implemented trust verification are rejected.

TCP and the Linux PTY fixture multiplex the existing text protocol with bounded `PSFW` binary frames. Both accept `--firmware-dir`; `--latency-ms` and response fragmentation affect firmware acknowledgements as well as text replies. Use the **same directory** after restarting Python to recover its identity, confirmed offset and active version. Only one process can open a firmware directory at a time. Files use fixed names or validated digests: `state.json`, `pending.bin` and `active-<packageDigest>.bin`. Do not edit these files while the emulator is running.

An acknowledgement follows a flushed payload write and atomic checkpoint persistence. Windows atomic replacement retries only access/sharing/lock errors (WinError 5, 32 and 33), at most six attempts with 310 ms total backoff; persistent failures propagate without advancing the confirmed offset or changing permissions. Interrupted transfers retain their checkpoint and leave the old active version intact. Resume requires the same device UUID, exact package digest, original manifest and chunk size. Duplicate chunks with identical bytes are idempotent; altered bytes, gaps and unexpected sequences are rejected. Cancel pauses the transfer, retaining its checkpoint. A different package cannot replace that checkpoint accidentally. To abandon a development fixture permanently, stop Python and explicitly choose a new empty firmware directory; that creates a new emulated device identity.

Commit verifies both the payload SHA-256 and SHA-256 of the complete original package before atomically changing the active version. A repeated commit after a lost acknowledgement returns the same result. Startup verifies an existing active payload and fails closed if its persisted data is corrupt. See the repository [firmware protocol](../FIRMWARE_PROTOCOL.md) and [recovery guide](../FIRMWARE_RECOVERY.md) for framing, state transitions, end-to-end commands and limits. Python coverage can be run from the repository root with `.\.venv\Scripts\python.exe -m pytest emulator/tests/test_firmware.py -q`.

## Environment and launch

Python 3.13 is the verified Windows development environment. TCP uses only the Python standard library. The serial backend uses PySerial 3.5; tests use pytest 9.2.0. Linux PTY execution requires Linux and is distinct from the verified Windows TCP workflow. From the repository root in PowerShell:

```powershell
.\.venv\Scripts\python.exe --version
.\.venv\Scripts\python.exe -m pip check
.\.venv\Scripts\python.exe -m pytest emulator/tests -q

Set-Location emulator
..\.venv\Scripts\python.exe -m portscope_emulator --port 8765
```

For a new environment, create it with `py -3.13 -m venv .venv`, then install the pinned serial/test dependencies with `.\.venv\Scripts\python.exe -m pip install -r emulator/requirements.txt`. Do not recreate an existing working environment unnecessarily.

The server binds **only `127.0.0.1`**. There is no configurable host, public-network listener or remote command facility. `--port` accepts 0–65535; 0 requests an available test port. Startup prints one JSON line containing the actual address:

```json
{"event":"ready","host":"127.0.0.1","port":8765}
```

Use Ctrl+C for graceful interactive shutdown. The server closes its listener and connected clients, cancels pending response work and releases the port. A stopped JSON event confirms completion. A busy port produces a nonzero exit and error on stderr; choose a different port rather than terminating unrelated processes.

## Protocol

One request and one response per line, using strict UTF-8 and LF (`\n`). CRLF requests are accepted; responses always end in LF. Requests are limited to **2,048 bytes excluding LF**, including any terminal CR. The limit is in encoded bytes, not characters. C0/C1 control characters, DEL, invalid UTF-8, empty requests and arguments to commands other than ECHO are malformed. Commands are case-sensitive and uppercase. ECHO preserves spaces within and after nonempty text; bare `ECHO` and `ECHO ` both return `ECHO`.

| Request | Response, excluding LF |
| --- | --- |
| `PING` | `PONG` |
| `VERSION` | `FW 1.0.0` |
| `STATUS` | `STATE READY` |
| `INFO` | `INFO {"name":"PortScope Test Device","id":"EMU-001","firmware":"1.0.0","hardware":"1.0","state":"READY"}` |
| `UPTIME` | `UPTIME N`, whole monotonic seconds since this Python device process started |
| `ECHO text` | `ECHO text` |
| `ECHO` | `ECHO` |
| `HELP` | `COMMANDS PING VERSION STATUS INFO UPTIME ECHO HELP` |

Unknown commands return `ERR UNKNOWN_COMMAND`. Invalid complete requests return `ERR MALFORMED_INPUT`; subsequent valid requests can still work. Excessive input returns `ERR MESSAGE_TOO_LONG` and closes that client to avoid ambiguous framing. A truncated request at EOF is malformed. Protocol errors bypass configured response faults so validation remains observable.

The server accepts up to eight simultaneous clients by default (`--max-clients`, 1–64). It processes requests sequentially for each client. New clients above that limit are closed. Incomplete/idle requests expire after 120 seconds (`--idle-timeout`). Input buffers, response write deadlines and client tasks are bounded; no request history is retained. This protocol has no request IDs: PortScope invalidates its TCP session on a request timeout, and reconnection is required before sending again. No command is automatically retried.

## Fault simulation

Flags apply to all valid requests for that emulator process. Restart the emulator without them to recover normal operation.

```powershell
# From emulator/; delayed replies and UTF-8 byte fragmentation
..\.venv\Scripts\python.exe -m portscope_emulator --latency-ms 150 --fragment-size 1 --fragment-delay-ms 5

# Suppress responses so PortScope reaches its request timeout
..\.venv\Scripts\python.exe -m portscope_emulator --fault timeout

# Close the TCP client when a request arrives
..\.venv\Scripts\python.exe -m portscope_emulator --fault disconnect

# Return deliberately invalid UTF-8 bytes followed by LF
..\.venv\Scripts\python.exe -m portscope_emulator --fault invalid
```

Latency allows 0–60,000 ms; fragment size allows 0–4,096 bytes (0 disables fragmentation); inter-fragment delay allows 0–5,000 ms. Fragmentation deliberately works on bytes, including within a multibyte UTF-8 character, to exercise the application's line assembler. `--fault invalid` sends `FF FE 0A`; PortScope must reject it rather than silently replacing bytes. Faults exercise TCP handling and do not affect physical hardware.

## Electron integration and manual verification

Start the emulator and then start PortScope from a second terminal using `npm.cmd run dev`. Open **Virtual simulator**, select **Python emulator** under **External Emulator**, set **Emulator port** to the same local port and connect. The inspector initially says **External Python emulator**; Read device information replaces that label with the actual returned device name. The host is fixed to localhost in the main process.

1. Send `PING` and confirm `PONG`; read firmware and confirm `1.0.0` (`FW 1.0.0` on the wire).
2. Send `INFO` to retrieve the device fields above. Send `ECHO` with a unique message and compare the returned text.
3. Stop Python. The interface must report connection loss and prevent sending.
4. Restart Python on the same port and use Reconnect. Firmware must be read again; old responses must not appear.
5. Disconnect the external emulator, select the built-in simulator and verify its independent PING/version/recovery workflow. Physical discovery remains read-only and available throughout.

The built-in simulator and external emulator each have an independent connection manager using the same transport/framing implementation. They can remain connected simultaneously. Selecting a row changes the terminal target without disconnecting either session. TCP is not physical serial or USB communication.

## Linux virtual serial fixture

The serial fixture runs separately from the desktop UI. It creates two Linux PTY pairs, puts their slaves in raw mode, and relays bytes between the masters with bounded 4 KiB buffers per direction. PySerial opens the emulator slave; PortScope's actual native `serialport` adapter opens the application slave. There is no TCP substitution and no `socat` or virtual driver requirement. PTYs exercise OS byte-stream/native-binding behavior, not electrical signals, modem lines, parity errors or physical baud timing.

From the repository root on Linux:

```bash
python3.13 -m venv .venv
.venv/bin/python -m pip install -r emulator/requirements.txt
.venv/bin/python -m pytest emulator/tests -q
cd emulator
../.venv/bin/python -u -m portscope_emulator.virtual_serial \
  --token local-development-fixture-001 --trace-requests \
  --baud-rate 115200 --data-bits 8 --stop-bits 1 --parity none --flow-control none
```

Use Ctrl+C to close the fixture. Automated callers add `--control-stdin` and supply their own random ownership token. The ready JSON manifest includes `protocol: "portscope-pty-v1"`, the Python PID, echoed token, `path`, `emulatorPath`, both master descriptor numbers, serial settings and a generation number. Endpoints are allocated dynamically; never copy an endpoint from an earlier run. The test helper validates the child process and its owned PTY masters before permitting native access. No serial path argument is accepted by this CLI.

Serial settings support baud rates 50–4,000,000, data bits 5–8, stop bits 1/1.5/2, parity none/even/odd/mark/space, and flow control none/rtscts/xonxoff. OS/PTY support may reject some settings; the integration fixture uses 115200, 8N1, no flow control. Configuration support does not establish physical framing correctness. The same latency, fragmentation and fault flags documented above apply. A disconnect fault closes the entire fixture so native clients observe a genuine PTY hangup. Successful writes optionally emit `serial-write` trace events containing byte count and the actual payload as hexadecimal; traces remain opt-in and local.

The test-only stdin channel accepts `SHUTDOWN` and `RESET`; EOF also shuts down. RESET cancels pending response tasks, stops the relay, drains both PTY pairs and starts a new emulator session on the same owned endpoints. It acknowledges only after cleanup with `{"event":"reset","generation":1}`. This explicit boundary matters: an uncorrelated LF serial protocol cannot identify a late reply from an old request on the same wire. Tests reset the fixture before reconnecting after a timeout. No failed command is automatically resent. These controls are never accepted through the device protocol.

Shutdown waits for bounded PySerial reader/writer operations, closes the serial handle, removes event-loop subscriptions and closes all PTY descriptors. A successful CLI shutdown reports `{"event":"stopped","transport":"serial","openHandles":0}`. On Windows/macOS the PTY harness fails before opening any device; Linux tests are explicitly skipped there. For the native application path, CI commands and verification limits see [SERIAL_INTEGRATION.md](../SERIAL_INTEGRATION.md).

For explicit development evidence, add `--trace-requests`. Each valid request then prints a JSON event containing `command`, `reply` and `fault`. These payloads can contain whatever you type; tracing is off by default and is never written to a log file by this application. Under a failure fault `reply` is null. A normal successful ECHO can be matched against both the Python trace and Electron console.

## Automated integration

From the repository root:

```powershell
.\.venv\Scripts\python.exe -m pytest emulator/tests -q
npm.cmd run test:emulator:integration
npm.cmd run smoke:emulator
```

`npm.cmd run test:emulator:python` is a portable wrapper for the pytest command. The integration and smoke helpers use the repository `.venv` by default. For a dedicated test environment, `PORTSCOPE_TEST_PYTHON` may point to a Python executable; this test-only setting cannot redirect the desktop application's transport or cause production Electron to launch a process. Run these commands sequentially. The smoke command builds application assets, not installers, and requires a graphical desktop session.

Tests cover model responses, strict framing, malformed/excessive input, bounded clients, idle cleanup, delayed/fragmented bytes, timeout/disconnect/invalid faults, listener reuse, and independent subprocess startup/shutdown. TCP tests use dynamic ports. Serial unit tests use an explicitly injected memory adapter; separately marked Linux integration tests use actual PySerial and newly allocated PTYs for all commands, multi-line requests, faults, reset/reconnection, process ownership and handle cleanup. All use `asyncio.run`; pytest-asyncio is unnecessary.

The TypeScript and Electron harnesses launch a separate Python process with `--port 0 --control-stdin --trace-requests`, parse the ready JSON line and connect through the actual TCP transport. `--control-stdin` is a test process-control channel: `SHUTDOWN\n` or stdin EOF gracefully stops the server. It is **not** a network protocol command. The reader uses a daemon raw-file-descriptor thread for Windows pipe compatibility and bounded control input. Production Electron does not launch arbitrary Python commands or expose this control channel to the renderer.

## Troubleshooting and limits

See [VERIFICATION.md](./VERIFICATION.md) for Phase 9D's exact commands, file inventory, final local results, observed timing failures and real Electron/Python evidence.

- `No module named portscope_emulator`: launch from the `emulator` directory using the command above, or explicitly set `PYTHONPATH` to that directory in your test process.
- Connection refused: check the ready JSON event and matching port. The app never launches the Python emulator automatically.
- Timeout or lost connection: inspect selected fault flags, stop the old process cleanly, restart without faults and reconnect. PortScope intentionally discards a timed-out session.
- No physical device appears: TCP emulation does not create COM ports or USB devices; those are separate read-only discovery sections.
- This is a local development protocol without authentication. Other local processes can connect. Do not tunnel or expose the listener to a network, and do not send secrets.
- The emulator is not bundled with the desktop application. Linux PTYs validate native OS serial byte exchange when actually executed; they do not validate physical hardware, electrical framing, third-party device drivers or USB transfers. Cross-platform Python behavior should only be described as verified after execution on that OS.
