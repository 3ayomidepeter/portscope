"""The device model owns responses, independently of TCP or Electron."""

import json
import time
from collections.abc import Callable

from .protocol import COMMANDS, Request


class Device:
    def __init__(self, clock: Callable[[], float] = time.monotonic) -> None:
        self._clock = clock
        self._started_at = clock()

    @property
    def information(self) -> dict[str, str]:
        return {
            "name": "PortScope Test Device",
            "id": "EMU-001",
            "firmware": "1.0.0",
            "hardware": "1.0",
            "state": "READY",
        }

    def respond(self, request: Request) -> str:
        match request.command:
            case "PING":
                return "PONG"
            case "VERSION":
                return "FW 1.0.0"
            case "STATUS":
                return "STATE READY"
            case "INFO":
                return "INFO " + json.dumps(self.information, separators=(",", ":"))
            case "UPTIME":
                return f"UPTIME {max(0, int(self._clock() - self._started_at))}"
            case "ECHO":
                return f"ECHO {request.argument}" if request.argument else "ECHO"
            case "HELP":
                return "COMMANDS " + " ".join(COMMANDS)
            case _:
                return "ERR UNKNOWN_COMMAND"
