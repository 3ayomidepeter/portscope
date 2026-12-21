# PortScope Python device emulator

This independent Python application emulates **PortScope Test Device / EMU-001** over localhost TCP. It does not import Electron, open physical serial ports, access USB, install drivers or execute received shell commands. It is an AI-assisted development fixture, not physical-device validation.

## Environment and launch

Python 3.13 is the verified development environment. The runtime uses only the Python standard library. The existing repository virtual environment contains pytest 9.2.0; pyserial is not used. From the repository root in PowerShell:

```powershell
.\.venv\Scripts\python.exe --version
.\.venv\Scripts\python.exe -m pip check
.\.venv\Scripts\python.exe -m pytest emulator/tests -q

Set-Location emulator
..\.venv\Scripts\python.exe -m portscope_emulator --port 8765
```

For a new environment, create it with `py -3.13 -m venv .venv`, then install test tooling with `.\.venv\Scripts\python.exe -m pip install -r emulator/requirements.txt`. No runtime packages are required. Do not recreate an existing working environment unnecessarily.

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

For explicit development evidence, add `--trace-requests`. Each valid request then prints a JSON event containing `command`, `reply` and `fault`. These payloads can contain whatever you type; tracing is off by default and is never written to a log file by this application. Under a failure fault `reply` is null. A normal successful ECHO can be matched against both the Python trace and Electron console.

## Automated integration

From the repository root:

```powershell
.\.venv\Scripts\python.exe -m pytest emulator/tests -q
npm.cmd run test:emulator:integration
npm.cmd run smoke:emulator
```

`npm.cmd run test:emulator:python` is a portable wrapper for the pytest command. The integration and smoke helpers use the repository `.venv` by default. For a dedicated test environment, `PORTSCOPE_TEST_PYTHON` may point to a Python executable; this test-only setting cannot redirect the desktop application's transport or cause production Electron to launch a process. Run these commands sequentially. The smoke command builds application assets, not installers, and requires a graphical desktop session.

Tests cover model responses, strict framing, malformed/excessive input, bounded clients, idle cleanup, delayed/fragmented bytes, timeout/disconnect/invalid faults, listener reuse, and independent subprocess startup/shutdown. They use dynamic TCP ports and `asyncio.run`; pytest-asyncio is unnecessary.

The TypeScript and Electron harnesses launch a separate Python process with `--port 0 --control-stdin --trace-requests`, parse the ready JSON line and connect through the actual TCP transport. `--control-stdin` is a test process-control channel: `SHUTDOWN\n` or stdin EOF gracefully stops the server. It is **not** a network protocol command. The reader uses a daemon raw-file-descriptor thread for Windows pipe compatibility and bounded control input. Production Electron does not launch arbitrary Python commands or expose this control channel to the renderer.

## Troubleshooting and limits

See [VERIFICATION.md](./VERIFICATION.md) for Phase 9D's exact commands, file inventory, final local results, observed timing failures and real Electron/Python evidence.

- `No module named portscope_emulator`: launch from the `emulator` directory using the command above, or explicitly set `PYTHONPATH` to that directory in your test process.
- Connection refused: check the ready JSON event and matching port. The app never launches the Python emulator automatically.
- Timeout or lost connection: inspect selected fault flags, stop the old process cleanly, restart without faults and reconnect. PortScope intentionally discards a timed-out session.
- No physical device appears: TCP emulation does not create COM ports or USB devices; those are separate read-only discovery sections.
- This is a local development protocol without authentication. Other local processes can connect. Do not tunnel or expose the listener to a network, and do not send secrets.
- The emulator is not bundled with the desktop application and does not validate physical hardware, serial framing, driver behavior or USB transfers. Cross-platform Python behavior should only be described as verified after execution on that OS.
