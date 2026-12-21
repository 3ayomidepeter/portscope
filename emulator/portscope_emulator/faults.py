"""Explicit response faults shared by the TCP and serial boundaries."""

import asyncio
from typing import Protocol

from .config import EmulatorConfig


class ResponseWriter(Protocol):
    def write(self, payload: bytes) -> None: ...
    async def drain(self) -> None: ...
    def close(self) -> None: ...


async def transmit(writer: ResponseWriter, payload: bytes, config: EmulatorConfig) -> bool:
    """Return False when the fault deliberately closes the connection."""
    if config.latency_ms:
        await asyncio.sleep(config.latency_ms / 1000)
    if config.fault == "timeout":
        return True  # No reply; the client must time out. Never resend it later.
    if config.fault == "disconnect":
        writer.close()
        return False
    if config.fault == "invalid":
        payload = b"\xff\xfe\n"
    size = config.fragment_size or len(payload)
    for offset in range(0, len(payload), size):
        writer.write(payload[offset : offset + size])
        await asyncio.wait_for(writer.drain(), timeout=config.write_timeout)
        if config.fragment_delay_ms and offset + size < len(payload):
            await asyncio.sleep(config.fragment_delay_ms / 1000)
    return True
