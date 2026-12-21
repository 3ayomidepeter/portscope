import asyncio
import json
import os
import sys
import threading
import uuid
from pathlib import Path

import pytest

from portscope_emulator.config import MAX_REQUEST_BYTES, EmulatorConfig, SerialConfig
from portscope_emulator.serial_transport import SerialEmulator, SerialWriter
from portscope_emulator.virtual_serial import VirtualSerialHarness


@pytest.mark.parametrize("changes", [
    {"baud_rate": 0}, {"baud_rate": 4_000_001}, {"baud_rate": True}, {"baud_rate": "115200"},
    {"data_bits": 4}, {"data_bits": 9}, {"data_bits": True},
    {"stop_bits": 0}, {"stop_bits": True}, {"stop_bits": float("nan")}, {"stop_bits": "1"},
    {"parity": "arbitrary"}, {"flow_control": "arbitrary"},
])
def test_invalid_serial_settings(changes: dict[str, object]) -> None:
    with pytest.raises(ValueError):
        SerialConfig(**changes)


def test_serial_settings_manifest() -> None:
    assert SerialConfig(baud_rate=9600, data_bits=7, stop_bits=2, parity="even", flow_control="xonxoff").manifest() == {
        "baudRate": 9600, "dataBits": 7, "stopBits": 2, "parity": "even", "flowControl": "xonxoff",
    }


class MemorySerial:
    """Unit-test adapter only; Linux integration below uses actual PySerial PTYs."""

    def __init__(self, **settings: object) -> None:
        self.settings = settings
        self.is_open = True
        self.incoming = bytearray()
        self.writes: list[bytes] = []
        self.wakeup = threading.Event()
        self.cancelled_reads = 0
        self.closed = 0

    @property
    def in_waiting(self) -> int:
        return len(self.incoming)

    def feed(self, payload: bytes) -> None:
        self.incoming.extend(payload)
        self.wakeup.set()

    def read(self, count: int) -> bytes:
        if not self.incoming:
            self.wakeup.wait(0.05)
            self.wakeup.clear()
        payload = bytes(self.incoming[:count])
        del self.incoming[:count]
        return payload

    def write(self, payload: bytes) -> int:
        self.writes.append(payload)
        return len(payload)

    def cancel_read(self) -> None:
        self.cancelled_reads += 1
        self.wakeup.set()

    def cancel_write(self) -> None:
        pass

    def close(self) -> None:
        self.closed += 1
        self.is_open = False


async def eventually(check) -> None:
    async with asyncio.timeout(3):
        while not check():
            await asyncio.sleep(0.005)


def test_serial_backend_reuses_protocol_faults_and_applies_settings() -> None:
    async def scenario() -> None:
        port = MemorySerial()
        trace = []
        settings = SerialConfig(baud_rate=19200, stop_bits=2, parity="odd", flow_control="rtscts")

        def factory(**arguments: object) -> MemorySerial:
            port.settings = arguments
            return port

        emulator = await SerialEmulator(
            "unit-test-owned-endpoint", settings,
            EmulatorConfig(fragment_size=2), trace=trace.append, serial_factory=factory,
        ).start()
        try:
            port.feed(b"PING\nVERSION\r\nUNKNOWN\n\xff\nECHO serial-unit\n")
            expected = b"PONG\nFW 1.0.0\nERR UNKNOWN_COMMAND\nERR MALFORMED_INPUT\nECHO serial-unit\n"
            await eventually(lambda: b"".join(port.writes) == expected)
            assert port.settings == {
                "port": "unit-test-owned-endpoint", "baudrate": 19200, "bytesize": 8,
                "stopbits": 2, "parity": "O", "xonxoff": False, "rtscts": True,
                "dsrdtr": False, "timeout": 0.05, "write_timeout": 5.0,
            }
            assert port.writes[:3] == [b"PO", b"NG", b"\n"]
            await eventually(lambda: sum(event["bytes"] for event in trace if event["event"] == "serial-write") == len(expected))
            assert sum(event["bytes"] for event in trace if event["event"] == "serial-write") == len(expected)
            await eventually(lambda: emulator._read_task is not None)
        finally:
            await asyncio.gather(emulator.close(), emulator.close())
        assert emulator.task.done() and not emulator.is_open
        assert emulator._read_task is None and port.cancelled_reads >= 1
    asyncio.run(scenario())


def test_serial_shutdown_cancels_pending_latency_without_writing() -> None:
    async def scenario() -> None:
        port = MemorySerial()
        trace = []
        emulator = await SerialEmulator(
            "unit-test-owned-endpoint", SerialConfig(), EmulatorConfig(latency_ms=60000),
            serial_factory=lambda **_: port, trace=trace.append,
        ).start()
        port.feed(b"PING\n")
        await eventually(lambda: any(event["event"] == "request" for event in trace))
        await asyncio.wait_for(emulator.close(), 2)
        assert emulator.task.done() and port.writes == [] and not port.is_open
        with pytest.raises(RuntimeError, match="already"):
            await emulator.start()
    asyncio.run(scenario())


def test_serial_excessive_request_closes_and_bounds_storage() -> None:
    async def scenario() -> None:
        port = MemorySerial()
        emulator = await SerialEmulator(
            "unit-test-owned-endpoint", SerialConfig(), EmulatorConfig(), serial_factory=lambda **_: port,
        ).start()
        port.feed(b"x" * (MAX_REQUEST_BYTES + 1))
        await asyncio.wait_for(emulator.task, 2)
        assert b"".join(port.writes) == b"ERR MESSAGE_TOO_LONG\n"
        assert not port.is_open
        await emulator.close()
    asyncio.run(scenario())


def test_serial_writer_rejects_partial_writes_and_unbounded_buffer() -> None:
    class PartialSerial(MemorySerial):
        def write(self, payload: bytes) -> int:
            return len(payload) - 1

    async def scenario() -> None:
        writer = SerialWriter(PartialSerial())
        with pytest.raises(BufferError):
            writer.write(b"x" * 8193)
        writer.write(b"PONG\n")
        with pytest.raises(ConnectionError, match="complete"):
            await writer.drain()
        writer.close()
        with pytest.raises(ConnectionError, match="closed"):
            writer.write(b"x")
    asyncio.run(scenario())


def test_serial_writer_cancellation_awaits_worker_exit() -> None:
    class BlockingSerial(MemorySerial):
        def __init__(self) -> None:
            super().__init__()
            self.started = threading.Event()
            self.cancel = threading.Event()
            self.finished = False

        def write(self, payload: bytes) -> int:
            self.started.set()
            self.cancel.wait(1)
            self.finished = True
            return 0

        def cancel_write(self) -> None:
            self.cancel.set()

    async def scenario() -> None:
        port = BlockingSerial()
        writer = SerialWriter(port)
        writer.write(b"PING\n")
        task = asyncio.create_task(writer.drain())
        await eventually(port.started.is_set)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert port.finished and writer._pending is None
    asyncio.run(scenario())


def test_virtual_serial_fixture_fails_closed_outside_linux(monkeypatch) -> None:
    async def scenario() -> None:
        harness = VirtualSerialHarness(EmulatorConfig())
        with pytest.raises(RuntimeError, match="requires Linux"):
            await harness.start()
        assert harness.open_handles == 0
        await harness.close()
    monkeypatch.setattr(sys, "platform", "win32")
    asyncio.run(scenario())


def test_fixture_cleanup_attempts_all_owned_resources_and_preserves_failures(monkeypatch) -> None:
    class FailingEmulator:
        async def close(self) -> None:
            raise RuntimeError("injected emulator close failure")

    async def scenario() -> None:
        harness = VirtualSerialHarness(EmulatorConfig())
        harness.emulator = FailingEmulator()
        owned_descriptors = [900001, 900002, 900003, 900004]
        harness._fds[:] = owned_descriptors
        relay = asyncio.create_task(asyncio.sleep(60))
        harness._relays[:] = [relay]
        attempted = []
        original_close = os.close

        def close(fd: int) -> None:
            if fd not in owned_descriptors:
                return original_close(fd)
            attempted.append(fd)
            if fd == 900002:
                raise OSError("injected descriptor close failure")

        with monkeypatch.context() as patch:
            patch.setattr(os, "close", close)
            with pytest.raises(ExceptionGroup) as failure:
                await harness.close()
            assert [str(error) for error in failure.value.exceptions] == [
                "injected emulator close failure", "injected descriptor close failure",
            ]
            assert attempted == owned_descriptors
            assert relay.cancelled() and harness.relay_tasks == ()
            assert harness.open_handles == 1  # Failed OS closure must remain visible.
            with pytest.raises(ExceptionGroup):
                await harness.close()
            assert attempted == owned_descriptors
    asyncio.run(scenario())


def test_serial_cleanup_closes_handle_after_worker_failure() -> None:
    async def failed_task() -> None:
        raise RuntimeError("injected worker failure")

    async def scenario() -> None:
        port = MemorySerial()
        emulator = SerialEmulator("unit-test-owned-endpoint", SerialConfig(), EmulatorConfig())
        emulator._port = port
        emulator._task = asyncio.create_task(failed_task())
        await asyncio.wait({emulator._task})
        with pytest.raises(ExceptionGroup) as failure:
            await emulator.close()
        assert str(failure.value.exceptions[0]) == "injected worker failure"
        assert port.closed == 1 and not port.is_open
    asyncio.run(scenario())


linux_only = pytest.mark.skipif(sys.platform != "linux", reason="Real operating-system PTYs require Linux")


@linux_only
def test_linux_real_pyserial_all_commands_multiple_lines_and_fragments() -> None:
    import serial

    async def scenario() -> None:
        trace = []
        async with VirtualSerialHarness(EmulatorConfig(fragment_size=2, fragment_delay_ms=1), trace=trace.append) as harness:
            port = serial.Serial(harness.application_path, 115200, timeout=2, write_timeout=2)
            unique = f"ECHO actual-pty-{uuid.uuid4()}"
            try:
                port.write(f"PING\nVERSION\nSTATUS\nINFO\n{unique}\nUPTIME\nHELP\n".encode())
                replies = [await asyncio.to_thread(port.readline) for _ in range(7)]
                assert replies[:3] == [b"PONG\n", b"FW 1.0.0\n", b"STATE READY\n"]
                assert json.loads(replies[3][5:])["id"] == "EMU-001"
                assert replies[4] == unique.encode() + b"\n"
                assert replies[5].startswith(b"UPTIME ")
                assert replies[6] == b"COMMANDS PING VERSION STATUS INFO UPTIME ECHO HELP\n"
                await eventually(lambda: sum(event["bytes"] for event in trace if event["event"] == "serial-write") == sum(map(len, replies)))
                chunks = [event for event in trace if event["event"] == "serial-write"]
                assert len(chunks) > len(replies)
                assert sum(event["bytes"] for event in chunks) == sum(map(len, replies))
            finally:
                port.close()
        assert harness.open_handles == 0 and harness.relay_tasks == () and not harness.emulator.is_open
    asyncio.run(scenario())


@linux_only
@pytest.mark.parametrize("fault", ["timeout", "invalid", "disconnect"])
def test_linux_real_pyserial_faults(fault: str) -> None:
    import serial

    async def scenario() -> None:
        async with VirtualSerialHarness(EmulatorConfig(fault=fault)) as harness:
            port = serial.Serial(harness.application_path, 115200, timeout=0.2, write_timeout=1)
            try:
                port.write(b"PING\n")
                if fault == "disconnect":
                    await asyncio.wait_for(harness.emulator.task, 2)
                    assert not harness.emulator.is_open
                    await harness.close()
                    with pytest.raises(serial.SerialException):
                        await asyncio.to_thread(port.read, 1)
                else:
                    assert await asyncio.to_thread(port.readline) == (b"\xff\xfe\n" if fault == "invalid" else b"")
            finally:
                port.close()
    asyncio.run(scenario())


@linux_only
def test_linux_reset_cancels_late_response_and_reconnects_same_owned_endpoint() -> None:
    import serial

    async def scenario() -> None:
        trace = []
        async with VirtualSerialHarness(EmulatorConfig(latency_ms=150), trace=trace.append) as harness:
            path = harness.application_path
            port = serial.Serial(path, 115200, timeout=0.02, write_timeout=1)
            port.write(b"ECHO stale-session\n")
            await eventually(lambda: any(event.get("command") == "ECHO stale-session" for event in trace))
            assert await asyncio.to_thread(port.readline) == b""
            port.close()
            await harness.reset()
            assert harness.generation == 1 and harness.application_path == path
            port = serial.Serial(path, 115200, timeout=2, write_timeout=1)
            try:
                port.write(b"ECHO fresh-session\n")
                assert await asyncio.to_thread(port.readline) == b"ECHO fresh-session\n"
                assert not any(bytes.fromhex(event["chunk"]).find(b"stale-session") >= 0 for event in trace if event["event"] == "serial-write")
            finally:
                port.close()
        assert not Path(path).exists()
    asyncio.run(scenario())


@linux_only
def test_linux_descriptor_and_task_cleanup_after_repeated_fixtures() -> None:
    async def scenario() -> None:
        baseline = len(os.listdir("/proc/self/fd"))
        for _ in range(3):
            harness = await VirtualSerialHarness(EmulatorConfig()).start()
            manifest = harness.manifest("python-unit-ownership")
            assert manifest["path"] != manifest["emulatorPath"]
            fdinfo = Path(f"/proc/self/fdinfo/{manifest['masters']['application']}").read_text()
            assert f"tty-index:\t{Path(harness.application_path).name}" in fdinfo
            await asyncio.gather(harness.close(), harness.close())
            assert harness.emulator.task.done() and harness.relay_tasks == ()
            assert not Path(harness.application_path).exists()
        assert len(os.listdir("/proc/self/fd")) == baseline
    asyncio.run(scenario())


@linux_only
def test_linux_independent_fixture_process_manifest_reset_and_shutdown() -> None:
    async def scenario() -> None:
        token = uuid.uuid4().hex
        process = await asyncio.create_subprocess_exec(
            sys.executable, "-u", "-m", "portscope_emulator.virtual_serial", "--token", token, "--control-stdin",
            cwd=Path(__file__).resolve().parents[1], stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
            env={**os.environ, "PYTHONDONTWRITEBYTECODE": "1"},
        )
        try:
            ready = json.loads(await asyncio.wait_for(process.stdout.readline(), 10))
            assert ready["token"] == token and ready["pid"] == process.pid and ready["transport"] == "serial"
            assert ready["protocol"] == "portscope-pty-v1" and ready["generation"] == 0
            process.stdin.write(b"RESET\n")
            await process.stdin.drain()
            assert json.loads(await asyncio.wait_for(process.stdout.readline(), 3)) == {"event": "reset", "generation": 1}
            process.stdin.write(b"SHUTDOWN\n")
            await process.stdin.drain()
            remaining, errors = await asyncio.wait_for(process.communicate(), 5)
            assert process.returncode == 0 and errors == b""
            assert json.loads(remaining) == {"event": "stopped", "transport": "serial", "openHandles": 0}
            assert not Path(ready["path"]).exists() and not Path(ready["emulatorPath"]).exists()
        finally:
            if process.returncode is None:
                process.stdin.close()
                await asyncio.wait_for(process.wait(), 5)
    asyncio.run(scenario())
