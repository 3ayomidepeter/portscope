import json

import pytest

from portscope_emulator.config import MAX_REQUEST_BYTES, EmulatorConfig
from portscope_emulator.device import Device
from portscope_emulator.protocol import ProtocolError, parse_request


@pytest.mark.parametrize(("command", "expected"), [
    (b"PING", "PONG"),
    (b"VERSION", "FW 1.0.0"),
    (b"STATUS", "STATE READY"),
    (b"HELP", "COMMANDS PING VERSION STATUS INFO UPTIME ECHO HELP"),
    (b"ECHO", "ECHO"),
    (b"ECHO hello", "ECHO hello"),
    (b"ECHO two  spaces ", "ECHO two  spaces "),
    ("ECHO café ☃".encode(), "ECHO café ☃"),
    (b"PING\r", "PONG"),
])
def test_documented_commands(command: bytes, expected: str) -> None:
    assert Device().respond(parse_request(command)) == expected


def test_information_is_fixed_and_json() -> None:
    response = Device().respond(parse_request(b"INFO"))
    assert response.startswith("INFO ")
    assert json.loads(response[5:]) == {
        "name": "PortScope Test Device", "id": "EMU-001", "firmware": "1.0.0",
        "hardware": "1.0", "state": "READY",
    }
    assert " " not in response[5:].replace("PortScope Test Device", "")


def test_uptime_uses_injected_monotonic_clock() -> None:
    now = [100.0]
    device = Device(clock=lambda: now[0])
    assert device.respond(parse_request(b"UPTIME")) == "UPTIME 0"
    now[0] += 3.9
    assert device.respond(parse_request(b"UPTIME")) == "UPTIME 3"


@pytest.mark.parametrize("payload", [
    b"", b"\xff", b"PING\x00", b"PING\t", b"PING\n", b"PING\r\r",
    b"ECHO \x7f", "ECHO \u0085".encode(), b" PING", b"PING argument",
])
def test_malformed_input(payload: bytes) -> None:
    with pytest.raises(ProtocolError, match="MALFORMED_INPUT"):
        parse_request(payload)


@pytest.mark.parametrize("payload", [b"UNKNOWN", b"ping", b"cmd.exe", b"$(whoami)"])
def test_unknown_commands_are_never_executed(payload: bytes) -> None:
    with pytest.raises(ProtocolError, match="UNKNOWN_COMMAND"):
        parse_request(payload)


def test_length_is_utf8_bytes_and_cr_counts() -> None:
    assert parse_request(b"ECHO " + b"a" * (MAX_REQUEST_BYTES - 5)).command == "ECHO"
    for payload in (b"ECHO " + b"a" * (MAX_REQUEST_BYTES - 4),
                    ("ECHO " + "é" * 1022).encode(),
                    b"ECHO " + b"a" * (MAX_REQUEST_BYTES - 5) + b"\r"):
        with pytest.raises(ProtocolError, match="MESSAGE_TOO_LONG"):
            parse_request(payload)


@pytest.mark.parametrize("changes", [
    {"port": -1}, {"port": 65536}, {"port": True}, {"port": "8765"},
    {"latency_ms": -1}, {"latency_ms": 60001}, {"fragment_size": -1},
    {"fragment_delay_ms": 5001}, {"max_clients": 0}, {"max_clients": 65},
    {"fault": "arbitrary"}, {"idle_timeout": 0}, {"write_timeout": float("inf")},
    {"idle_timeout": float("nan")}, {"write_timeout": True},
])
def test_invalid_configuration(changes: dict[str, object]) -> None:
    with pytest.raises(ValueError):
        EmulatorConfig(**changes)


def test_port_zero_is_reserved_for_automatic_test_allocation() -> None:
    assert EmulatorConfig(port=0).port == 0
