"""Bounded asyncio server. Only loopback TCP is used; no physical device is opened."""

import asyncio
from collections.abc import Callable
from contextlib import suppress
from typing import Any

from .config import HOST, MAX_REQUEST_BYTES, EmulatorConfig
from .device import Device
from .faults import transmit
from .protocol import ProtocolError, encode_response, parse_request

Trace = Callable[[dict[str, Any]], None]


class EmulatorServer:
    def __init__(self, config: EmulatorConfig, device: Device | None = None, trace: Trace | None = None) -> None:
        self.config = config
        self.device = device or Device()
        self._trace = trace
        self._server: asyncio.Server | None = None
        self._writers: set[asyncio.StreamWriter] = set()
        self._tasks: set[asyncio.Task[None]] = set()
        self._closing = False
        self._close_task: asyncio.Task[None] | None = None

    @property
    def port(self) -> int:
        if self._server is None or not self._server.sockets:
            raise RuntimeError("The emulator has not started")
        return int(self._server.sockets[0].getsockname()[1])

    @property
    def client_count(self) -> int:
        return len(self._writers)

    @property
    def task_count(self) -> int:
        return len(self._tasks)

    async def start(self) -> "EmulatorServer":
        if self._server is not None or self._closing:
            raise RuntimeError("This emulator server has already started or closed")
        self._server = await asyncio.start_server(
            self._accept, HOST, self.config.port,
            limit=MAX_REQUEST_BYTES + 1, backlog=self.config.max_clients,
        )
        return self

    def _accept(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        if self._closing or len(self._writers) >= self.config.max_clients:
            writer.close()
            return
        self._writers.add(writer)
        task = asyncio.create_task(self._client(reader, writer))
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)

    async def _client(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        try:
            while not self._closing:
                try:
                    line = await asyncio.wait_for(reader.readuntil(b"\n"), timeout=self.config.idle_timeout)
                except asyncio.LimitOverrunError:
                    await self._error(writer, "MESSAGE_TOO_LONG")
                    break  # Do not retain or try to resynchronize an unbounded line.
                except asyncio.IncompleteReadError as error:
                    if error.partial:
                        await self._error(writer, "MALFORMED_INPUT")
                    break
                try:
                    request = parse_request(line[:-1])
                except ProtocolError as error:
                    await self._error(writer, error.code)
                    if error.code == "MESSAGE_TOO_LONG":
                        break
                    continue
                response = self.device.respond(request)
                if self._trace is not None:
                    self._trace({
                        "event": "request", "command": request.text,
                        "reply": response if self.config.fault == "none" else None,
                        "fault": self.config.fault,
                    })
                if not await transmit(writer, encode_response(response), self.config):
                    break
        except (ConnectionError, OSError, TimeoutError):
            pass  # A disconnected/idle/non-reading client does not affect other sessions.
        finally:
            self._writers.discard(writer)
            writer.close()
            with suppress(ConnectionError, OSError, TimeoutError):
                await asyncio.wait_for(writer.wait_closed(), timeout=1.0)

    async def _error(self, writer: asyncio.StreamWriter, code: str) -> None:
        # Protocol errors remain readable even when response faults are selected.
        writer.write(encode_response(f"ERR {code}"))
        await asyncio.wait_for(writer.drain(), timeout=self.config.write_timeout)

    async def close(self) -> None:
        if self._close_task is None:
            self._closing = True
            self._close_task = asyncio.create_task(self._shutdown())
        await asyncio.shield(self._close_task)

    async def _shutdown(self) -> None:
        if self._server is not None:
            self._server.close()
        for writer in tuple(self._writers):
            writer.close()
        tasks = tuple(self._tasks)
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        self._tasks.clear()
        self._writers.clear()
        if self._server is not None:
            # Modern asyncio waits for accepted connections too. Close clients first.
            await self._server.wait_closed()

    async def __aenter__(self) -> "EmulatorServer":
        return await self.start()

    async def __aexit__(self, *_: object) -> None:
        await self.close()
