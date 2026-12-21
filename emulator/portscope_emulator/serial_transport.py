"""PySerial backend for explicitly allocated virtual-serial test endpoints.

No discovery or automatic port opening occurs here. The CLI allocator supplies
an owned PTY; TCP imports do not require PySerial. Worker operations have bounded
OS timeouts and cancellation is awaited before the underlying handle is closed.
"""

import asyncio
from collections.abc import Callable
from contextlib import suppress
from typing import Any

from .config import MAX_REQUEST_BYTES, EmulatorConfig, SerialConfig
from .device import Device
from .firmware import FirmwareError, FirmwareStore, Multiplexer, process_frame
from .processor import RequestProcessor, Trace


class SerialWriter:
    def __init__(self, port: Any, trace: Trace | None = None) -> None:
        self.port = port
        self.trace = trace
        self.buffer = bytearray()
        self.closed = False
        self._pending: asyncio.Task[int] | None = None

    def write(self, payload: bytes) -> None:
        if self.closed:
            raise ConnectionError("The serial emulator endpoint is closed")
        if len(self.buffer) + len(payload) > 8192:
            raise BufferError("The serial response buffer limit was exceeded")
        self.buffer.extend(payload)

    async def drain(self) -> None:
        if not self.buffer:
            return
        if self._pending is not None:
            raise RuntimeError("Overlapping serial writes are not supported")
        payload = bytes(self.buffer)
        self.buffer.clear()
        self._pending = asyncio.create_task(asyncio.to_thread(self.port.write, payload))
        try:
            count = await asyncio.shield(self._pending)
            if count != len(payload):
                raise ConnectionError("The serial emulator could not write the complete response")
            if self.trace is not None:
                self.trace({"event": "serial-write", "bytes": count, "chunk": payload.hex()})
        except asyncio.CancelledError:
            with suppress(OSError):
                self.port.cancel_write()
            # Shielding keeps the worker observable until its bounded write ends.
            await asyncio.gather(self._pending, return_exceptions=True)
            raise
        finally:
            self._pending = None

    def close(self) -> None:
        # The owner closes the OS handle after its reader/writer tasks finish.
        self.closed = True
        self.buffer.clear()


class SerialEmulator:
    def __init__(
        self, path: str, settings: SerialConfig, config: EmulatorConfig,
        device: Device | None = None, trace: Trace | None = None,
        serial_factory: Callable[..., Any] | None = None,
    ) -> None:
        self.path = path
        self.settings = settings
        self.config = config
        self.firmware = FirmwareStore(config.firmware_dir) if config.firmware_dir else None
        self.device = device or Device(firmware_store=self.firmware)
        self.trace = trace
        self._factory = serial_factory
        self._port: Any = None
        self._writer: SerialWriter | None = None
        self._task: asyncio.Task[None] | None = None
        self._read_task: asyncio.Task[bytes] | None = None
        self._closing = False
        self._close_task: asyncio.Task[None] | None = None
        self.error: str | None = None

    @property
    def task(self) -> asyncio.Task[None]:
        if self._task is None:
            raise RuntimeError("The serial emulator has not started")
        return self._task

    @property
    def is_open(self) -> bool:
        return self._port is not None and bool(self._port.is_open)

    async def start(self) -> "SerialEmulator":
        if self._task is not None or self._closing:
            raise RuntimeError("This serial emulator has already started or closed")
        if self._factory is None:
            import serial
            factory = serial.Serial
        else:
            factory = self._factory
        parity = {"none": "N", "even": "E", "odd": "O", "mark": "M", "space": "S"}
        try:
            self._port = factory(
                port=self.path, baudrate=self.settings.baud_rate, bytesize=self.settings.data_bits,
                stopbits=self.settings.stop_bits, parity=parity[self.settings.parity],
                xonxoff=self.settings.flow_control == "xonxoff",
                rtscts=self.settings.flow_control == "rtscts", dsrdtr=False,
                timeout=0.05, write_timeout=self.config.write_timeout,
            )
        except BaseException:
            if self.firmware is not None:
                self.firmware.close()
            raise
        self._writer = SerialWriter(self._port, self.trace)
        self._task = asyncio.create_task(self._serve(), name="portscope-serial-emulator")
        return self

    def _read_bytes(self) -> bytes:
        first = self._port.read(1)
        if not first:
            return b""
        remaining = min(int(self._port.in_waiting), MAX_REQUEST_BYTES)
        return first + (self._port.read(remaining) if remaining else b"")

    async def _read(self) -> bytes:
        self._read_task = asyncio.create_task(asyncio.to_thread(self._read_bytes))
        try:
            return await asyncio.shield(self._read_task)
        except asyncio.CancelledError:
            with suppress(OSError):
                self._port.cancel_read()
            await asyncio.gather(self._read_task, return_exceptions=True)
            raise
        finally:
            self._read_task = None

    async def _serve(self) -> None:
        assert self._writer is not None
        processor = RequestProcessor(self.config, self.device, self.trace)
        decoder = Multiplexer()
        owner = object()
        try:
            while not self._closing and not self._writer.closed:
                chunk = await self._read()
                if not chunk:
                    continue
                try:
                    messages = decoder.feed(chunk)
                except FirmwareError as error:
                    await processor.error(self._writer, error.code)
                    return
                for kind, request_id, body in messages:
                    if kind:
                        keep_open = await process_frame(self.firmware, kind, request_id, body, owner, self._writer, self.config)
                    else:
                        keep_open = await processor.process(body, self._writer)
                    if not keep_open:
                        return
        except (OSError, ConnectionError, TimeoutError) as error:
            if not self._closing:
                self.error = str(error)
                if self.trace is not None:
                    self.trace({"event": "serial-error", "message": self.error})
        finally:
            decoder.pending.clear()
            if self.firmware is not None:
                self.firmware.release(owner)
                self.firmware.close()
            self._writer.close()
            self._port.close()

    async def close(self) -> None:
        if self._close_task is None:
            self._closing = True
            self._close_task = asyncio.create_task(self._shutdown())
        await asyncio.shield(self._close_task)

    async def _shutdown(self) -> None:
        errors: list[BaseException] = []
        if self._task is not None:
            self._task.cancel()
            try:
                results = await asyncio.gather(self._task, return_exceptions=True)
                errors.extend(result for result in results if isinstance(result, BaseException) and not isinstance(result, asyncio.CancelledError))
            except BaseException as error:
                errors.append(error)
        if self._port is not None:
            try:
                self._port.close()
            except BaseException as error:
                errors.append(error)
        if self.firmware is not None:
            self.firmware.close()
        if errors:
            raise BaseExceptionGroup("Serial emulator cleanup failed", errors)

    async def __aenter__(self) -> "SerialEmulator":
        return await self.start()

    async def __aexit__(self, *_: object) -> None:
        await self.close()
