"""Bounded configuration; the listening address is deliberately not configurable."""

from dataclasses import dataclass
from math import isfinite
from typing import Literal

HOST = "127.0.0.1"
MAX_REQUEST_BYTES = 2048
Fault = Literal["none", "timeout", "disconnect", "invalid"]


@dataclass(frozen=True)
class EmulatorConfig:
    port: int = 8765
    latency_ms: int = 0
    fragment_size: int = 0
    fragment_delay_ms: int = 0
    fault: Fault = "none"
    max_clients: int = 8
    idle_timeout: float = 120.0
    write_timeout: float = 5.0
    firmware_dir: str | None = None

    def __post_init__(self) -> None:
        bounds = {
            "port": (0, 65535),
            "latency_ms": (0, 60000),
            "fragment_size": (0, 4096),
            "fragment_delay_ms": (0, 5000),
            "max_clients": (1, 64),
        }
        for field, (minimum, maximum) in bounds.items():
            value = getattr(self, field)
            if type(value) is not int or not minimum <= value <= maximum:
                raise ValueError(f"{field} must be an integer from {minimum} to {maximum}")
        if self.fault not in ("none", "timeout", "disconnect", "invalid"):
            raise ValueError("fault must be none, timeout, disconnect or invalid")
        if self.firmware_dir is not None and (type(self.firmware_dir) is not str or not self.firmware_dir or "\x00" in self.firmware_dir):
            raise ValueError("firmware_dir must be an explicit local directory path")
        for field in ("idle_timeout", "write_timeout"):
            value = getattr(self, field)
            if isinstance(value, bool) or not isinstance(value, (int, float)):
                raise ValueError(f"{field} must be a finite number from 0.01 to 3600 seconds")
            if not isfinite(value) or not 0.01 <= value <= 3600:
                raise ValueError(f"{field} must be a finite number from 0.01 to 3600 seconds")


@dataclass(frozen=True)
class SerialConfig:
    """Serial framing; endpoint allocation is owned separately by the test harness."""

    baud_rate: int = 115200
    data_bits: int = 8
    stop_bits: float = 1
    parity: str = "none"
    flow_control: str = "none"

    def __post_init__(self) -> None:
        if type(self.baud_rate) is not int or not 50 <= self.baud_rate <= 4_000_000:
            raise ValueError("baud_rate must be an integer from 50 to 4000000")
        if type(self.data_bits) is not int or self.data_bits not in (5, 6, 7, 8):
            raise ValueError("data_bits must be 5, 6, 7 or 8")
        if type(self.stop_bits) not in (int, float) or self.stop_bits not in (1, 1.5, 2):
            raise ValueError("stop_bits must be 1, 1.5 or 2")
        if self.parity not in ("none", "even", "odd", "mark", "space"):
            raise ValueError("parity must be none, even, odd, mark or space")
        if self.flow_control not in ("none", "rtscts", "xonxoff"):
            raise ValueError("flow_control must be none, rtscts or xonxoff")

    def manifest(self) -> dict[str, object]:
        return {
            "baudRate": self.baud_rate, "dataBits": self.data_bits,
            "stopBits": self.stop_bits, "parity": self.parity,
            "flowControl": self.flow_control,
        }
