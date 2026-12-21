"""Strict LF-delimited UTF-8 requests. No command invokes operating-system APIs."""

from dataclasses import dataclass

from .config import MAX_REQUEST_BYTES

COMMANDS = ("PING", "VERSION", "STATUS", "INFO", "UPTIME", "ECHO", "HELP")


class ProtocolError(ValueError):
    def __init__(self, code: str) -> None:
        self.code = code
        super().__init__(code)


@dataclass(frozen=True)
class Request:
    command: str
    argument: str = ""

    @property
    def text(self) -> str:
        return f"{self.command} {self.argument}" if self.argument else self.command


def parse_request(payload: bytes) -> Request:
    """Parse bytes excluding LF; an optional terminal CR is accepted and counted."""
    if len(payload) > MAX_REQUEST_BYTES:
        raise ProtocolError("MESSAGE_TOO_LONG")
    if payload.endswith(b"\r"):
        payload = payload[:-1]
    try:
        text = payload.decode("utf-8", errors="strict")
    except UnicodeDecodeError as error:
        raise ProtocolError("MALFORMED_INPUT") from error
    if not text or any(ord(char) < 32 or 127 <= ord(char) <= 159 for char in text):
        raise ProtocolError("MALFORMED_INPUT")
    command, separator, argument = text.partition(" ")
    if not command:
        raise ProtocolError("MALFORMED_INPUT")
    if command not in COMMANDS:
        raise ProtocolError("UNKNOWN_COMMAND")
    if separator and command != "ECHO":
        raise ProtocolError("MALFORMED_INPUT")
    return Request(command, argument)


def encode_response(response: str) -> bytes:
    return response.encode("utf-8", errors="strict") + b"\n"
