"""One protocol/device/fault path, independent of the connection transport."""

import asyncio
from collections.abc import Callable
from typing import Any

from .config import EmulatorConfig
from .device import Device
from .faults import ResponseWriter, transmit
from .protocol import ProtocolError, encode_response, parse_request

Trace = Callable[[dict[str, Any]], None]


class RequestProcessor:
    def __init__(self, config: EmulatorConfig, device: Device, trace: Trace | None = None) -> None:
        self.config = config
        self.device = device
        self.trace = trace

    async def error(self, writer: ResponseWriter, code: str) -> None:
        # Input validation remains observable even when response faults are enabled.
        writer.write(encode_response(f"ERR {code}"))
        await asyncio.wait_for(writer.drain(), timeout=self.config.write_timeout)

    async def process(self, payload: bytes, writer: ResponseWriter) -> bool:
        """Process one line excluding LF. False requests endpoint/session closure."""
        try:
            request = parse_request(payload)
        except ProtocolError as error:
            await self.error(writer, error.code)
            return error.code != "MESSAGE_TOO_LONG"
        response = self.device.respond(request)
        if self.trace is not None:
            self.trace({
                "event": "request", "command": request.text,
                "reply": response if self.config.fault == "none" else None,
                "fault": self.config.fault,
            })
        return await transmit(writer, encode_response(response), self.config)
