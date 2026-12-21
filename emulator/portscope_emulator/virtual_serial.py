"""Linux-only, self-allocating raw PTY fixture. Never accepts a device path.

Two PTY slaves are connected by a bounded relay between their masters. PySerial
opens one slave; PortScope's native serialport binding opens the other. These are
operating-system serial endpoints, not sockets or mocked serial implementations.
"""

import argparse
import asyncio
import json
import os
import re
import signal
import sys
from contextlib import suppress

from .__main__ import emit, watch_stdin
from .config import EmulatorConfig, SerialConfig
from .processor import Trace
from .serial_transport import SerialEmulator


class VirtualSerialHarness:
    def __init__(self, config: EmulatorConfig, settings: SerialConfig | None = None, trace: Trace | None = None) -> None:
        self.config = config
        self.settings = settings or SerialConfig()
        self.trace = trace
        self.generation = 0
        self.application_path = ""
        self.emulator_path = ""
        self.emulator: SerialEmulator | None = None
        self._fds: list[int] = []
        self._relays: list[asyncio.Task[None]] = []
        self._closed = False
        self._lock = asyncio.Lock()
        self._close_task: asyncio.Task[None] | None = None

    @property
    def open_handles(self) -> int:
        return len(self._fds)

    @property
    def relay_tasks(self) -> tuple[asyncio.Task[None], ...]:
        return tuple(self._relays)

    async def start(self) -> "VirtualSerialHarness":
        if sys.platform != "linux":
            raise RuntimeError("The virtual serial fixture requires Linux; no physical serial port will be opened")
        if self._fds or self._closed:
            raise RuntimeError("This virtual serial fixture has already started or closed")
        import pty
        import tty
        try:
            for _ in range(2):
                master, slave = pty.openpty()
                self._fds.extend((master, slave))
                tty.setraw(slave)
                os.set_blocking(master, False)
            self.application_path = os.ttyname(self._fds[1])
            self.emulator_path = os.ttyname(self._fds[3])
            self.emulator = await SerialEmulator(
                self.emulator_path, self.settings, self.config, trace=self.trace,
            ).start()
            self._start_relays()
        except BaseException:
            await self.close()
            raise
        return self

    def manifest(self, token: str) -> dict[str, object]:
        if len(self._fds) != 4 or self.emulator is None:
            raise RuntimeError("The virtual serial fixture is not running")
        return {
            "event": "ready", "transport": "serial", "protocol": "portscope-pty-v1",
            "pid": os.getpid(), "token": token,
            "path": self.application_path, "emulatorPath": self.emulator_path,
            "masters": {"application": self._fds[0], "emulator": self._fds[2]},
            "settings": self.settings.manifest(), "generation": self.generation,
        }

    async def _ready(self, fd: int, *, write: bool = False) -> None:
        loop = asyncio.get_running_loop()
        future = loop.create_future()

        def resume() -> None:
            if not future.done():
                future.set_result(None)

        if write:
            loop.add_writer(fd, resume)
        else:
            loop.add_reader(fd, resume)
        try:
            await future
        finally:
            if write:
                loop.remove_writer(fd)
            else:
                loop.remove_reader(fd)

    async def _relay(self, source: int, destination: int) -> None:
        # At most one 4096-byte chunk per direction is retained. Backpressure
        # removes the source reader while the destination cannot accept data.
        while True:
            await self._ready(source)
            try:
                payload = os.read(source, 4096)
            except BlockingIOError:
                continue
            if not payload:
                raise ConnectionError("An owned PTY master unexpectedly reached EOF")
            pending = memoryview(payload)
            while pending:
                try:
                    count = os.write(destination, pending)
                    if count <= 0:
                        raise ConnectionError("An owned PTY relay write made no progress")
                    pending = pending[count:]
                except BlockingIOError:
                    await self._ready(destination, write=True)

    def _start_relays(self) -> None:
        self._relays = [
            asyncio.create_task(self._relay(self._fds[0], self._fds[2]), name="pty-application-to-emulator"),
            asyncio.create_task(self._relay(self._fds[2], self._fds[0]), name="pty-emulator-to-application"),
        ]

    async def _stop_relays(self) -> None:
        for task in self._relays:
            task.cancel()
        results = await asyncio.gather(*self._relays, return_exceptions=True)
        self._relays.clear()
        errors = [result for result in results if isinstance(result, BaseException) and not isinstance(result, asyncio.CancelledError)]
        if errors:
            raise BaseExceptionGroup("Virtual serial relay cleanup failed", errors)

    async def reset(self) -> None:
        """Cancel the old fixture session and drain its queues before reusing it.

        LF-only serial protocols have no request IDs. A timeout cannot make a
        late reply distinguishable on the same wire; this explicit test reset
        provides a new session boundary rather than promising unsafe recovery.
        """
        import termios
        async with self._lock:
            if self._closed or self.emulator is None:
                raise RuntimeError("Cannot reset a closed virtual serial fixture")
            await self.emulator.close()
            await self._stop_relays()
            for fd in self._fds:
                termios.tcflush(fd, termios.TCIOFLUSH)
            self.emulator = await SerialEmulator(
                self.emulator_path, self.settings, self.config, trace=self.trace,
            ).start()
            self._start_relays()
            self.generation += 1

    async def close(self) -> None:
        if self._close_task is None:
            self._closed = True
            self._close_task = asyncio.create_task(self._shutdown())
        await asyncio.shield(self._close_task)

    async def _shutdown(self) -> None:
        async with self._lock:
            self._closed = True
            errors: list[BaseException] = []
            if self.emulator is not None:
                try:
                    await self.emulator.close()
                except BaseException as error:
                    errors.append(error)
            try:
                await self._stop_relays()
            except BaseException as error:
                errors.append(error)
            failed_descriptors: list[int] = []
            for fd in self._fds:
                try:
                    os.close(fd)
                except OSError as error:
                    errors.append(error)
                    failed_descriptors.append(fd)
            # Do not report zero handles when an OS close operation failed.
            self._fds[:] = failed_descriptors
            if errors:
                raise BaseExceptionGroup("Virtual serial fixture cleanup failed", errors)

    async def __aenter__(self) -> "VirtualSerialHarness":
        return await self.start()

    async def __aexit__(self, *_: object) -> None:
        await self.close()


async def run(config: EmulatorConfig, settings: SerialConfig, token: str, control_stdin: bool, trace_requests: bool) -> None:
    stop = asyncio.Event()
    controls: asyncio.Queue[str] = asyncio.Queue(maxsize=1)
    loop = asyncio.get_running_loop()
    previous_signals: dict[signal.Signals, object] = {}

    def control(command: str) -> None:
        with suppress(asyncio.QueueFull):
            controls.put_nowait(command)

    for item in (signal.SIGINT, signal.SIGTERM):
        previous_signals[item] = signal.getsignal(item)
        signal.signal(item, lambda *_: loop.call_soon_threadsafe(stop.set))
    stop_task = asyncio.create_task(stop.wait())
    control_task: asyncio.Task[str] | None = None
    try:
        async with VirtualSerialHarness(config, settings, emit if trace_requests else None) as harness:
            emit(harness.manifest(token))
            if control_stdin:
                watch_stdin(loop, stop, control)
            while not stop.is_set():
                assert harness.emulator is not None
                control_task = asyncio.create_task(controls.get())
                watched = [stop_task, control_task, harness.emulator.task, *harness.relay_tasks]
                done, _ = await asyncio.wait(watched, return_when=asyncio.FIRST_COMPLETED)
                if stop_task in done:
                    break
                if control_task in done:
                    await harness.reset()
                    emit({"event": "reset", "generation": harness.generation})
                    continue
                if harness.emulator.task in done:
                    await harness.emulator.task
                    if harness.emulator.error is not None:
                        raise RuntimeError(harness.emulator.error)
                    break  # A deliberate disconnect fault closes both PTY endpoints.
                for task in harness.relay_tasks:
                    if task in done:
                        await task  # Unexpected relay failures must fail the harness.
                raise RuntimeError("The virtual serial relay stopped unexpectedly")
        emit({"event": "stopped", "transport": "serial", "openHandles": 0})
    finally:
        stop_task.cancel()
        if control_task is not None:
            control_task.cancel()
        await asyncio.gather(stop_task, *([control_task] if control_task else []), return_exceptions=True)
        for item, handler in previous_signals.items():
            signal.signal(item, handler)  # type: ignore[arg-type]


def main() -> int:
    parser = argparse.ArgumentParser(description="Linux-only PortScope PySerial fixture using newly allocated raw PTYs.")
    parser.add_argument("--token", required=True, help="Caller-generated ownership challenge, echoed in the ready manifest")
    parser.add_argument("--control-stdin", action="store_true")
    parser.add_argument("--trace-requests", action="store_true")
    parser.add_argument("--latency-ms", type=int, default=0)
    parser.add_argument("--fragment-size", type=int, default=0)
    parser.add_argument("--fragment-delay-ms", type=int, default=0)
    parser.add_argument("--fault", choices=("none", "timeout", "disconnect", "invalid"), default="none")
    parser.add_argument("--firmware-dir", help="Explicit development-only inert firmware/checkpoint directory; disabled when omitted")
    parser.add_argument("--baud-rate", type=int, default=115200)
    parser.add_argument("--data-bits", type=int, default=8)
    parser.add_argument("--stop-bits", type=float, default=1)
    parser.add_argument("--parity", choices=("none", "even", "odd", "mark", "space"), default="none")
    parser.add_argument("--flow-control", choices=("none", "rtscts", "xonxoff"), default="none")
    arguments = parser.parse_args()
    if not re.fullmatch(r"[A-Za-z0-9_-]{16,128}", arguments.token):
        parser.error("token must contain 16-128 ASCII letters, digits, underscores or hyphens")
    try:
        config = EmulatorConfig(
            latency_ms=arguments.latency_ms, fragment_size=arguments.fragment_size,
            fragment_delay_ms=arguments.fragment_delay_ms, fault=arguments.fault,
            firmware_dir=arguments.firmware_dir,
        )
        settings = SerialConfig(
            baud_rate=arguments.baud_rate, data_bits=arguments.data_bits,
            stop_bits=arguments.stop_bits, parity=arguments.parity, flow_control=arguments.flow_control,
        )
    except ValueError as error:
        parser.error(str(error))
    try:
        asyncio.run(run(config, settings, arguments.token, arguments.control_stdin, arguments.trace_requests))
    except (OSError, RuntimeError, ImportError, ValueError) as error:
        print(json.dumps({"event": "error", "message": str(error)}), file=sys.stderr, flush=True)
        return 1
    except KeyboardInterrupt:
        return 130
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
