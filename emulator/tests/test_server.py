import asyncio
import json
import os
import sys
from contextlib import suppress
from pathlib import Path

import pytest

from portscope_emulator.config import HOST, MAX_REQUEST_BYTES, EmulatorConfig
from portscope_emulator.faults import transmit
from portscope_emulator.server import EmulatorServer


async def connect(server: EmulatorServer) -> tuple[asyncio.StreamReader, asyncio.StreamWriter]:
    return await asyncio.open_connection(HOST, server.port)


async def finish_client(writer: asyncio.StreamWriter) -> None:
    writer.close()
    with suppress(ConnectionError, OSError):
        await writer.wait_closed()


async def eventually(check) -> None:
    async with asyncio.timeout(2):
        while not check():
            await asyncio.sleep(0.005)


def test_real_socket_commands_multiple_lines_and_reconnection() -> None:
    async def scenario() -> None:
        traces = []
        async with EmulatorServer(EmulatorConfig(port=0), trace=traces.append) as server:
            reader, writer = await connect(server)
            writer.write(b"PING\nVERSION\r\nSTATUS\nECHO independent-python\nINFO\nUPTIME\nHELP\n")
            await writer.drain()
            assert await reader.readline() == b"PONG\n"
            assert await reader.readline() == b"FW 1.0.0\n"
            assert await reader.readline() == b"STATE READY\n"
            assert await reader.readline() == b"ECHO independent-python\n"
            assert json.loads((await reader.readline())[5:])["id"] == "EMU-001"
            assert (await reader.readline()).startswith(b"UPTIME ")
            assert (await reader.readline()).startswith(b"COMMANDS PING VERSION")
            await finish_client(writer)
            await eventually(lambda: server.client_count == 0 and server.task_count == 0)
            reader, writer = await connect(server)
            writer.write(b"PING\n")
            await writer.drain()
            assert await reader.readline() == b"PONG\n"
            await finish_client(writer)
        assert server.client_count == 0 and server.task_count == 0
        assert traces[3] == {
            "event": "request", "command": "ECHO independent-python",
            "reply": "ECHO independent-python", "fault": "none",
        }
    asyncio.run(scenario())


def test_malformed_and_unknown_lines_recover_without_disconnect() -> None:
    async def scenario() -> None:
        async with EmulatorServer(EmulatorConfig(port=0)) as server:
            reader, writer = await connect(server)
            writer.write(b"\xff\nPING\x00\nUNKNOWN\nPING\n")
            await writer.drain()
            assert await reader.readline() == b"ERR MALFORMED_INPUT\n"
            assert await reader.readline() == b"ERR MALFORMED_INPUT\n"
            assert await reader.readline() == b"ERR UNKNOWN_COMMAND\n"
            assert await reader.readline() == b"PONG\n"
            await finish_client(writer)
    asyncio.run(scenario())


@pytest.mark.parametrize("terminated", [True, False])
def test_excessive_input_is_bounded_and_connection_closed(terminated: bool) -> None:
    async def scenario() -> None:
        async with EmulatorServer(EmulatorConfig(port=0)) as server:
            reader, writer = await connect(server)
            writer.write(b"A" * (MAX_REQUEST_BYTES + 2) + (b"\n" if terminated else b""))
            await writer.drain()
            assert await asyncio.wait_for(reader.readline(), 2) == b"ERR MESSAGE_TOO_LONG\n"
            assert await reader.read() == b""
            await finish_client(writer)
    asyncio.run(scenario())


def test_client_limit_rejects_extra_connection_without_disrupting_first() -> None:
    async def scenario() -> None:
        async with EmulatorServer(EmulatorConfig(port=0, max_clients=1)) as server:
            reader, writer = await connect(server)
            await eventually(lambda: server.client_count == 1)
            extra_reader, extra_writer = await connect(server)
            assert await asyncio.wait_for(extra_reader.read(), 2) == b""
            writer.write(b"PING\n")
            await writer.drain()
            assert await reader.readline() == b"PONG\n"
            await finish_client(extra_writer)
            await finish_client(writer)
    asyncio.run(scenario())


def test_idle_client_is_cleaned_up() -> None:
    async def scenario() -> None:
        async with EmulatorServer(EmulatorConfig(port=0, idle_timeout=0.03)) as server:
            reader, writer = await connect(server)
            assert await asyncio.wait_for(reader.read(), 2) == b""
            await eventually(lambda: server.client_count == 0 and server.task_count == 0)
            await finish_client(writer)
    asyncio.run(scenario())


def test_fragmented_delayed_response_over_real_socket() -> None:
    async def scenario() -> None:
        async with EmulatorServer(EmulatorConfig(
            port=0, latency_ms=10, fragment_size=1, fragment_delay_ms=2,
        )) as server:
            reader, writer = await connect(server)
            writer.write("ECHO café\n".encode())
            await writer.drain()
            assert await asyncio.wait_for(reader.readline(), 2) == "ECHO café\n".encode()
            await finish_client(writer)
    asyncio.run(scenario())


def test_fragment_boundaries_and_backpressure_are_explicit() -> None:
    class Writer:
        def __init__(self) -> None:
            self.chunks: list[bytes] = []
            self.drains = 0

        def write(self, chunk: bytes) -> None:
            self.chunks.append(chunk)

        async def drain(self) -> None:
            self.drains += 1

    async def scenario() -> None:
        writer = Writer()
        assert await transmit(writer, b"PONG\n", EmulatorConfig(fragment_size=2))
        assert writer.chunks == [b"PO", b"NG", b"\n"]
        assert writer.drains == 3
    asyncio.run(scenario())


@pytest.mark.parametrize(("fault", "expected"), [
    ("disconnect", b""), ("invalid", b"\xff\xfe\n"),
])
def test_faults_reach_real_socket(fault: str, expected: bytes) -> None:
    async def scenario() -> None:
        async with EmulatorServer(EmulatorConfig(port=0, fault=fault)) as server:
            reader, writer = await connect(server)
            writer.write(b"PING\n")
            await writer.drain()
            assert await asyncio.wait_for(reader.readline(), 2) == expected
            await finish_client(writer)
    asyncio.run(scenario())


def test_timeout_fault_never_retransmits_a_response() -> None:
    async def scenario() -> None:
        async with EmulatorServer(EmulatorConfig(port=0, fault="timeout")) as server:
            reader, writer = await connect(server)
            writer.write(b"PING\nVERSION\n")
            await writer.drain()
            with pytest.raises(TimeoutError):
                await asyncio.wait_for(reader.readline(), 0.04)
            assert server.client_count == 1
            await finish_client(writer)
            await eventually(lambda: server.client_count == 0 and server.task_count == 0)
    asyncio.run(scenario())


def test_shutdown_cancels_delayed_replies_and_releases_listening_port() -> None:
    async def scenario() -> None:
        server = await EmulatorServer(EmulatorConfig(port=0, latency_ms=60000)).start()
        port = server.port
        reader, writer = await connect(server)
        writer.write(b"PING\n")
        await writer.drain()
        await eventually(lambda: server.task_count == 1)
        await asyncio.wait_for(asyncio.gather(server.close(), server.close()), 2)
        assert await reader.read() == b""
        assert server.task_count == 0 and server.client_count == 0
        await finish_client(writer)
        async with EmulatorServer(EmulatorConfig(port=port)) as replacement:
            reader, writer = await connect(replacement)
            writer.write(b"PING\n")
            await writer.drain()
            assert await reader.readline() == b"PONG\n"
            await finish_client(writer)
    asyncio.run(scenario())


@pytest.mark.parametrize("shutdown", [b"SHUTDOWN\n", None])
def test_independent_cli_process_ready_trace_and_graceful_shutdown(shutdown: bytes | None) -> None:
    async def scenario() -> None:
        process = await asyncio.create_subprocess_exec(
            sys.executable, "-m", "portscope_emulator", "--port", "0", "--control-stdin", "--trace-requests",
            cwd=Path(__file__).resolve().parents[1],
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
            env={**os.environ, "PYTHONDONTWRITEBYTECODE": "1"},
        )
        try:
            ready = json.loads(await asyncio.wait_for(process.stdout.readline(), 10))
            assert ready["event"] == "ready" and ready["host"] == HOST
            reader, writer = await asyncio.open_connection(HOST, ready["port"])
            writer.write(b"ECHO separate-process-evidence\n")
            await writer.drain()
            assert await reader.readline() == b"ECHO separate-process-evidence\n"
            trace = json.loads(await process.stdout.readline())
            assert trace["command"] == "ECHO separate-process-evidence"
            assert trace["reply"] == "ECHO separate-process-evidence"
            if shutdown is not None:
                process.stdin.write(shutdown)
                await process.stdin.drain()
            else:
                process.stdin.close()
            remaining, errors = await asyncio.wait_for(process.communicate(), 5)
            assert process.returncode == 0 and errors == b""
            assert json.loads(remaining)["event"] == "stopped"
            assert await reader.read() == b""
            await finish_client(writer)
        finally:
            if process.returncode is None:
                process.terminate()  # Failure cleanup only; successful shutdown is asserted above.
                await process.wait()
    asyncio.run(scenario())
