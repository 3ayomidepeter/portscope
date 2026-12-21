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
        for field in ("idle_timeout", "write_timeout"):
            value = getattr(self, field)
            if isinstance(value, bool) or not isinstance(value, (int, float)):
                raise ValueError(f"{field} must be a finite number from 0.01 to 3600 seconds")
            if not isfinite(value) or not 0.01 <= value <= 3600:
                raise ValueError(f"{field} must be a finite number from 0.01 to 3600 seconds")
