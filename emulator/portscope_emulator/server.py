"""Bounded asyncio server. Only loopback TCP is used; no physical device is opened."""

import asyncio
from contextlib import suppress

from .config import HOST, MAX_REQUEST_BYTES, EmulatorConfig
from .device import Device
from .firmware import FirmwareError, FirmwareStore, Multiplexer, process_frame
from .processor import RequestProcessor, Trace


class EmulatorServer:
    def __init__(self, config: EmulatorConfig, device: Device | None = None, trace: Trace | None = None) -> None:
        self.config = config
        self.firmware = FirmwareStore(config.firmware_dir) if config.firmware_dir else None
        self.device = device or Device(firmware_store=self.firmware)
        self._trace = trace
        self._processor = RequestProcessor(config, self.device, trace)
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
        try:
            self._server = await asyncio.start_server(
                self._accept, HOST, self.config.port,
                limit=MAX_REQUEST_BYTES + 1, backlog=self.config.max_clients,
            )
        except BaseException:
            if self.firmware is not None:
                self.firmware.close()
            raise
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
        decoder = Multiplexer()
        owner = object()
        loop = asyncio.get_running_loop()
        deadline = loop.time() + self.config.idle_timeout
        try:
            while not self._closing:
                try:
                    chunk = await asyncio.wait_for(reader.read(4096), timeout=max(0, deadline - loop.time()))
                    if not chunk:
                        if decoder.pending:
                            await self._error(writer, "MALFORMED_INPUT")
                        break
                    messages = decoder.feed(chunk)
                except FirmwareError as error:
                    await self._error(writer, error.code)
                    break
                for kind, request_id, body in messages:
                    if kind:
                        keep_open = await process_frame(self.firmware, kind, request_id, body, owner, writer, self.config)
                    else:
                        keep_open = await self._processor.process(body, writer)
                    if not keep_open:
                        return
                    deadline = loop.time() + self.config.idle_timeout
        except (ConnectionError, OSError, TimeoutError):
            pass  # A disconnected/idle/non-reading client does not affect other sessions.
        finally:
            if self.firmware is not None:
                self.firmware.release(owner)
            decoder.pending.clear()
            self._writers.discard(writer)
            writer.close()
            with suppress(ConnectionError, OSError, TimeoutError):
                await asyncio.wait_for(writer.wait_closed(), timeout=1.0)

    async def _error(self, writer: asyncio.StreamWriter, code: str) -> None:
        await self._processor.error(writer, code)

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
        if self.firmware is not None:
            self.firmware.close()

    async def __aenter__(self) -> "EmulatorServer":
        return await self.start()

    async def __aexit__(self, *_: object) -> None:
        await self.close()
