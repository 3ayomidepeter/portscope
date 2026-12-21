"""Run with python -m portscope_emulator from the emulator directory."""

import argparse
import asyncio
import json
import os
import signal
import sys
import threading
from collections.abc import Callable
from contextlib import suppress

from .config import HOST, EmulatorConfig
from .server import EmulatorServer


def emit(message: dict[str, object]) -> None:
    print(json.dumps(message, separators=(",", ":"), ensure_ascii=True), flush=True)


def watch_stdin(
    loop: asyncio.AbstractEventLoop, stop: asyncio.Event,
    on_control: Callable[[str], None] | None = None,
) -> None:
    """A daemon raw-fd reader works with Windows pipes without buffered-I/O locks."""
    def request_stop() -> None:
        with suppress(RuntimeError):
            loop.call_soon_threadsafe(stop.set)

    def read() -> None:
        pending = bytearray()
        try:
            while True:
                chunk = os.read(sys.stdin.fileno(), 64)
                if not chunk:
                    request_stop()
                    return
                pending.extend(chunk)
                while b"\n" in pending:
                    line, _, remaining = pending.partition(b"\n")
                    pending[:] = remaining
                    if line.rstrip(b"\r") == b"SHUTDOWN":
                        request_stop()
                        return
                    if line.rstrip(b"\r") == b"RESET" and on_control is not None:
                        with suppress(RuntimeError):
                            loop.call_soon_threadsafe(on_control, "RESET")
                if len(pending) > 64:
                    request_stop()
                    return
        except (OSError, ValueError):
            request_stop()

    threading.Thread(target=read, name="emulator-test-control", daemon=True).start()


async def run(config: EmulatorConfig, control_stdin: bool, trace_requests: bool) -> None:
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    previous_signals: dict[signal.Signals, object] = {}
    for item in (signal.SIGINT, signal.SIGTERM):
        previous_signals[item] = signal.getsignal(item)
        signal.signal(item, lambda *_: loop.call_soon_threadsafe(stop.set))
    try:
        async with EmulatorServer(config, trace=emit if trace_requests else None) as server:
            emit({"event": "ready", "host": HOST, "port": server.port})
            if control_stdin:
                watch_stdin(loop, stop)
            await stop.wait()
        emit({"event": "stopped"})
    finally:
        for item, handler in previous_signals.items():
            signal.signal(item, handler)  # type: ignore[arg-type]


def main() -> int:
    parser = argparse.ArgumentParser(description="Read-only PortScope test device on 127.0.0.1 TCP.")
    parser.add_argument("--port", type=int, default=8765, help="Local port, or 0 to allocate a test port")
    parser.add_argument("--latency-ms", type=int, default=0)
    parser.add_argument("--fragment-size", type=int, default=0, help="Bytes per fragment; 0 disables fragmentation")
    parser.add_argument("--fragment-delay-ms", type=int, default=0)
    parser.add_argument("--fault", choices=("none", "timeout", "disconnect", "invalid"), default="none")
    parser.add_argument("--max-clients", type=int, default=8)
    parser.add_argument("--idle-timeout", type=float, default=120.0, help="Seconds without a complete request")
    parser.add_argument("--control-stdin", action="store_true", help="Test harness: exit on SHUTDOWN or stdin EOF")
    parser.add_argument("--trace-requests", action="store_true", help="Development only: print request/reply payloads to stdout")
    parser.add_argument("--firmware-dir", help="Explicit development-only inert firmware/checkpoint directory; disabled when omitted")
    arguments = parser.parse_args()
    try:
        config = EmulatorConfig(
            port=arguments.port, latency_ms=arguments.latency_ms,
            fragment_size=arguments.fragment_size, fragment_delay_ms=arguments.fragment_delay_ms,
            fault=arguments.fault, max_clients=arguments.max_clients,
            idle_timeout=arguments.idle_timeout,
            firmware_dir=arguments.firmware_dir,
        )
    except ValueError as error:
        parser.error(str(error))
    try:
        asyncio.run(run(config, arguments.control_stdin, arguments.trace_requests))
    except (OSError, RuntimeError, ValueError) as error:
        print(json.dumps({"event": "error", "message": str(error)}), file=sys.stderr, flush=True)
        return 1
    except KeyboardInterrupt:
        return 130
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
