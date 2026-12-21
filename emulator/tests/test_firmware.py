import asyncio
import base64
import hashlib
import json
import struct
from pathlib import Path

import pytest

from portscope_emulator.config import EmulatorConfig
from portscope_emulator.firmware import (
    ACK, BEGIN, CANCEL, COMMIT, DATA, ERROR, HEADER, HELLO, MAX_BODY, STATUS,
    FirmwareError, FirmwareStore, Multiplexer, encode_frame, json_bytes,
    package_header, parse_manifest,
)
from portscope_emulator.firmware_fixtures import generate, make_package
from portscope_emulator.server import EmulatorServer
from portscope_emulator import firmware as firmware_module


def split_package(package: bytes) -> tuple[bytes, bytes]:
    length = struct.unpack(">I", package[8:12])[0]
    return package[12:12 + length], package[12 + length:]


def begin(store: FirmwareStore, package: bytes, owner: object, *, resume: bool = False, size: int = 256) -> dict:
    raw, _ = split_package(package)
    return store.request(BEGIN, json_bytes({
        "deviceId": store.state["deviceId"], "packageDigest": hashlib.sha256(package).hexdigest(),
        "manifestBase64": base64.b64encode(raw).decode(), "chunkSize": size, "resume": resume,
    }), owner)


def data(store: FirmwareStore, payload: bytes, offset: int, owner: object, *, size: int = 256) -> dict:
    chunk = payload[offset:offset + size]
    return store.request(DATA, struct.pack(">II", offset, offset // size) + hashlib.sha256(chunk).digest() + chunk, owner)


def identity(store: FirmwareStore, package: bytes) -> bytes:
    return json_bytes({"deviceId": store.state["deviceId"], "packageDigest": hashlib.sha256(package).hexdigest()})


def test_multiplexer_all_split_boundaries_and_coalesced_text_binary() -> None:
    binary = encode_frame(DATA, 19, bytes(range(256)) + b"\nPSFW\x00")
    message = b"PING\n" + binary + b"VERSION\n" + encode_frame(HELLO, 20, {})
    expected = [(0, 0, b"PING"), (DATA, 19, binary[HEADER.size:]), (0, 0, b"VERSION"), (HELLO, 20, b"{}")]
    for split in range(len(message) + 1):
        decoder = Multiplexer()
        assert decoder.feed(message[:split]) + decoder.feed(message[split:]) == expected
        assert not decoder.pending
    decoder = Multiplexer()
    assert [item for byte in message for item in decoder.feed(bytes([byte]))] == expected


@pytest.mark.parametrize("header", [
    HEADER.pack(b"PSFW", 2, HELLO, 0, 1, 0),
    HEADER.pack(b"PSFW", 1, HELLO, 1, 1, 0),
    HEADER.pack(b"PSFW", 1, 17, 0, 1, 0),
    HEADER.pack(b"PSFW", 1, DATA, 0, 1, MAX_BODY + 1),
])
def test_invalid_frame_headers_are_bounded(header: bytes) -> None:
    with pytest.raises(FirmwareError, match="header"):
        Multiplexer().feed(header)


@pytest.mark.parametrize("change", [
    {"formatVersion": True}, {"mode": "production"}, {"payloadSize": 0},
    {"payloadSize": 16 * 1024 * 1024 + 1}, {"sha256": "../active"},
    {"hardware": ["1.0", "1.0"]}, {"firmwareVersion": "1.2.3; execute"},
    {"signature": {"algorithm": "unsupported", "keyId": "x", "value": "x"}},
    {"unrecognizedPath": "../outside"},
])
def test_manifest_rejects_invalid_or_production_fields(change: dict) -> None:
    raw, _ = split_package(make_package("1.1.0", 513))
    with pytest.raises(FirmwareError):
        parse_manifest(json_bytes({**json.loads(raw), **change}))


def test_duplicate_json_fields_and_oversized_metadata_are_rejected() -> None:
    with pytest.raises(FirmwareError):
        parse_manifest(b'{"formatVersion":1,"formatVersion":1}')
    with pytest.raises(FirmwareError):
        parse_manifest(b" " * 8193)


def test_complete_transfer_activates_only_verified_bytes_and_survives_restart(tmp_path: Path) -> None:
    package = make_package("1.1.0", 777)
    _, payload = split_package(package)
    owner = object()
    store = FirmwareStore(tmp_path)
    device_id = store.state["deviceId"]
    try:
        assert begin(store, package, owner) == {"offset": 0, "sequence": 0}
        assert begin(store, package, owner) == {"offset": 0, "sequence": 0}  # lost BEGIN ACK
        for offset in range(0, len(payload), 256):
            assert store.state["firmwareVersion"] == "1.0.0"
            data(store, payload, offset, owner)
        expected = {"firmwareVersion": "1.1.0", "sha256": hashlib.sha256(payload).hexdigest()}
        assert store.request(COMMIT, identity(store, package), owner) == expected
        assert store.request(COMMIT, identity(store, package), owner) == expected  # lost COMMIT ACK
        assert (tmp_path / f"active-{hashlib.sha256(package).hexdigest()}.bin").read_bytes() == payload
        assert store.state["checkpoint"] is None
    finally:
        store.close()
    reopened = FirmwareStore(tmp_path)
    try:
        assert reopened.information()["deviceId"] == device_id
        assert reopened.information()["firmwareVersion"] == "1.1.0"
        assert reopened.information()["activePackageDigest"] == hashlib.sha256(package).hexdigest()
    finally:
        reopened.close()


def test_resume_identity_exact_package_chunk_size_and_durable_offset(tmp_path: Path) -> None:
    package = make_package("1.2.0", 1025)
    _, payload = split_package(package)
    owner = object()
    store = FirmwareStore(tmp_path)
    try:
        begin(store, package, owner)
        data(store, payload, 0, owner)
    finally:
        store.close()
    with (tmp_path / "pending.bin").open("ab") as stream:
        stream.write(b"unacknowledged crash tail")
    store = FirmwareStore(tmp_path)
    try:
        assert (tmp_path / "pending.bin").read_bytes() == payload[:256]
        assert store.state["firmwareVersion"] == "1.0.0"
        with pytest.raises(FirmwareError) as mismatch:
            begin(store, make_package("1.1.0", 1025), owner, resume=True)
        assert mismatch.value.code == "PACKAGE_MISMATCH"
        with pytest.raises(FirmwareError):
            begin(store, package, owner, resume=True, size=512)
        raw, _ = split_package(package)
        with pytest.raises(FirmwareError) as wrong_device:
            store.request(BEGIN, json_bytes({"deviceId": "other", "packageDigest": hashlib.sha256(package).hexdigest(), "manifestBase64": base64.b64encode(raw).decode(), "chunkSize": 256, "resume": True}), owner)
        assert wrong_device.value.code == "IDENTITY_MISMATCH"
        assert begin(store, package, owner, resume=True) == {"offset": 256, "sequence": 1}
        for offset in range(256, len(payload), 256):
            data(store, payload, offset, owner)
        assert store.request(COMMIT, identity(store, package), owner)["firmwareVersion"] == "1.2.0"
    finally:
        store.close()


def test_duplicate_chunk_is_idempotent_and_wrong_bytes_sequence_are_rejected(tmp_path: Path) -> None:
    store = FirmwareStore(tmp_path)
    package = make_package("1.1.0", 1024)
    _, payload = split_package(package)
    owner = object()
    try:
        begin(store, package, owner)
        assert data(store, payload, 0, owner) == data(store, payload, 0, owner) == {"offset": 256, "sequence": 1}
        with pytest.raises(FirmwareError) as wrong:
            data(store, bytes([payload[0] ^ 1]) + payload[1:], 0, owner)
        assert wrong.value.code == "CHUNK_INTEGRITY"
        with pytest.raises(FirmwareError) as gap:
            data(store, payload, 512, owner)
        assert gap.value.code == "SEQUENCE_MISMATCH"
        with pytest.raises(FirmwareError) as corrupt:
            store.request(DATA, struct.pack(">II", 256, 1) + bytes(32) + payload[256:512], owner)
        assert corrupt.value.code == "CHUNK_INTEGRITY"
        assert store.information()["checkpoint"]["offset"] == 256
        assert (tmp_path / "pending.bin").read_bytes() == payload[:256]
    finally:
        store.close()


def test_ownership_and_pause_retain_checkpoint_without_changing_active_version(tmp_path: Path) -> None:
    store = FirmwareStore(tmp_path)
    owner, other = object(), object()
    package = make_package("1.1.0", 1024)
    _, payload = split_package(package)
    try:
        begin(store, package, owner)
        data(store, payload, 0, owner)
        with pytest.raises(FirmwareError) as busy:
            begin(store, package, other, resume=True)
        assert busy.value.code == "BUSY"
        with pytest.raises(FirmwareError):
            data(store, payload, 256, other)
        assert store.request(CANCEL, identity(store, package), owner) == {"offset": 256, "sequence": 1}
        assert store.state["firmwareVersion"] == "1.0.0"
        assert begin(store, package, other, resume=True) == {"offset": 256, "sequence": 1}
        store.release(other)
        assert begin(store, package, owner, resume=True) == {"offset": 256, "sequence": 1}
    finally:
        store.close()


@pytest.mark.parametrize("corrupt_manifest", [False, True])
def test_final_payload_and_entire_package_digest_are_both_verified(tmp_path: Path, corrupt_manifest: bool) -> None:
    store = FirmwareStore(tmp_path)
    owner = object()
    package = make_package("1.1.0", 512, corrupt=not corrupt_manifest)
    raw, payload = split_package(package)
    if corrupt_manifest:
        # All manifest fields and payload digest remain valid; the exact JSON
        # bytes differ. Full-package hashing must detect the wrong identity.
        request_package = package_header(raw + b" ") + payload
    else:
        request_package = package
    try:
        begin(store, request_package, owner)
        if corrupt_manifest:
            store.state["checkpoint"]["packageDigest"] = hashlib.sha256(package).hexdigest()
            store._save()
        for offset in range(0, len(payload), 256):
            data(store, payload, offset, owner)
        with pytest.raises(FirmwareError) as rejected:
            store.request(COMMIT, identity(store, package), owner)
        assert rejected.value.code == "PACKAGE_INTEGRITY"
        assert store.state["firmwareVersion"] == "1.0.0"
        assert store.state["activePackageDigest"] is None
        assert not list(tmp_path.glob("active-*.bin"))
    finally:
        store.close()


def test_incompatible_package_rejected_before_checkpoint_created(tmp_path: Path) -> None:
    store = FirmwareStore(tmp_path)
    try:
        with pytest.raises(FirmwareError) as rejected:
            begin(store, make_package("1.1.0", 256, model="Another device"), object())
        assert rejected.value.code == "INCOMPATIBLE"
        assert store.state["checkpoint"] is None
        assert not (tmp_path / "pending.bin").exists()
    finally:
        store.close()


def test_store_is_exclusively_locked_and_corrupt_state_fails_closed(tmp_path: Path) -> None:
    store = FirmwareStore(tmp_path)
    try:
        with pytest.raises(OSError):
            FirmwareStore(tmp_path)
    finally:
        store.close()
    (tmp_path / "state.json").write_text('{"storeVersion":200}', encoding="utf-8")
    with pytest.raises(ValueError):
        FirmwareStore(tmp_path)


def test_failed_checkpoint_write_does_not_report_unconfirmed_bytes(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    store = FirmwareStore(tmp_path)
    owner = object()
    package = make_package("1.1.0", 512)
    _, payload = split_package(package)
    try:
        begin(store, package, owner)
        original = store._atomic
        def fail_write(name: str, payload: bytes) -> None:
            raise OSError("Injected checkpoint persistence failure")
        monkeypatch.setattr(store, "_atomic", fail_write)
        with pytest.raises(OSError):
            data(store, payload, 0, owner)
        assert store.information()["checkpoint"]["offset"] == 0
        assert json.loads((tmp_path / "state.json").read_text())["checkpoint"]["offset"] == 0
        monkeypatch.setattr(store, "_atomic", original)
        assert data(store, payload, 0, owner) == {"offset": 256, "sequence": 1}
    finally:
        store.close()


def test_tampered_active_inert_payload_fails_closed_on_restart(tmp_path: Path) -> None:
    store = FirmwareStore(tmp_path)
    package = make_package("1.1.0", 256)
    _, payload = split_package(package)
    owner = object()
    try:
        begin(store, package, owner)
        data(store, payload, 0, owner)
        store.request(COMMIT, identity(store, package), owner)
    finally:
        store.close()
    (tmp_path / f"active-{hashlib.sha256(package).hexdigest()}.bin").write_bytes(b"corrupted")
    with pytest.raises(ValueError, match="integrity"):
        FirmwareStore(tmp_path)


@pytest.mark.parametrize("code", [5, 32, 33])
def test_windows_atomic_replacement_retries_transient_sharing_errors(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, code: int) -> None:
    source, target = tmp_path / "state.json.tmp", tmp_path / "state.json"
    source.write_bytes(b"new durable checkpoint")
    target.write_bytes(b"old durable checkpoint")
    real_replace = firmware_module.os.replace
    attempts = []
    delays = []
    def replace_once_unlocked(source_path: Path, target_path: Path) -> None:
        attempts.append((source_path, target_path))
        if len(attempts) < 3:
            assert target.read_bytes() == b"old durable checkpoint"
            error = PermissionError("Injected Windows transient sharing denial")
            error.winerror = code
            raise error
        real_replace(source_path, target_path)
    monkeypatch.setattr(firmware_module, "_WINDOWS_REPLACE_RETRY", True)
    monkeypatch.setattr(firmware_module.os, "replace", replace_once_unlocked)
    monkeypatch.setattr(firmware_module.time, "sleep", delays.append)
    firmware_module.atomic_replace(source, target)
    assert len(attempts) == 3
    assert delays == [0.01, 0.02]
    assert target.read_bytes() == b"new durable checkpoint"
    assert not source.exists()


def test_windows_persistent_denial_is_bounded_and_preserves_checkpoint(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    store = FirmwareStore(tmp_path)
    owner = object()
    package = make_package("1.1.0", 512)
    _, payload = split_package(package)
    attempts, delays = [], []
    try:
        begin(store, package, owner)
        def deny(source: Path, destination: Path) -> None:
            attempts.append((source, destination))
            error = PermissionError("Injected persistent Windows access denial")
            error.winerror = 5
            raise error
        monkeypatch.setattr(firmware_module, "_WINDOWS_REPLACE_RETRY", True)
        monkeypatch.setattr(firmware_module.os, "replace", deny)
        monkeypatch.setattr(firmware_module.time, "sleep", delays.append)
        with pytest.raises(PermissionError, match="persistent"):
            data(store, payload, 0, owner)
        assert len(attempts) == 6
        assert delays == [0.01, 0.02, 0.04, 0.08, 0.16]
        assert sum(delays) == pytest.approx(0.31)
        assert store.state["checkpoint"]["offset"] == 0
        assert store.state["firmwareVersion"] == "1.0.0"
        assert json.loads((tmp_path / "state.json").read_text())["checkpoint"]["offset"] == 0
    finally:
        store.close()


@pytest.mark.parametrize(("windows", "code"), [(False, 5), (True, 2), (True, None)])
def test_unrelated_replace_errors_are_not_retried(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, windows: bool, code: int | None) -> None:
    attempts = []
    def fail(source: Path, destination: Path) -> None:
        attempts.append((source, destination))
        error = OSError("Injected unrelated filesystem error")
        if code is not None:
            error.winerror = code
        raise error
    monkeypatch.setattr(firmware_module, "_WINDOWS_REPLACE_RETRY", windows)
    monkeypatch.setattr(firmware_module.os, "replace", fail)
    monkeypatch.setattr(firmware_module.time, "sleep", lambda _: pytest.fail("Unrelated errors must not be delayed"))
    with pytest.raises(OSError, match="unrelated"):
        firmware_module.atomic_replace(tmp_path / "source", tmp_path / "destination")
    assert len(attempts) == 1


def test_generator_produces_real_binary_fixtures_with_declared_integrity(tmp_path: Path) -> None:
    generated = generate(tmp_path, 2049)
    assert len(generated) == 5
    for item in generated:
        package = Path(item["file"]).read_bytes()
        assert package[:8] == b"PSFWPK01"
        assert hashlib.sha256(package).hexdigest() == item["sha256"]
        raw, payload = split_package(package)
        manifest = parse_manifest(raw)
        assert manifest["payloadSize"] == len(payload) == 2049
        assert (hashlib.sha256(payload).hexdigest() == manifest["sha256"]) == ("corrupted" not in item["file"])
        assert manifest["signature"]["algorithm"] == "none"


def test_real_socket_binary_frames_fragmentation_and_text_coexistence(tmp_path: Path) -> None:
    async def scenario() -> None:
        async with EmulatorServer(EmulatorConfig(port=0, firmware_dir=str(tmp_path), fragment_size=7)) as server:
            reader, writer = await asyncio.open_connection("127.0.0.1", server.port)
            async def frame(kind: int, body: dict | bytes) -> tuple[int, dict]:
                request = encode_frame(kind, 42, body)
                for offset in range(0, len(request), 3):
                    writer.write(request[offset:offset + 3])
                    await writer.drain()
                header = await asyncio.wait_for(reader.readexactly(HEADER.size), 2)
                _, version, response_kind, reserved, request_id, size = HEADER.unpack(header)
                assert (version, reserved, request_id) == (1, 0, 42)
                return response_kind, json.loads(await reader.readexactly(size))
            try:
                kind, hello = await frame(HELLO, {})
                assert kind == ACK and hello["mode"] == "development-emulator"
                package = make_package("1.1.0", 513)
                raw, payload = split_package(package)
                package_digest = hashlib.sha256(package).hexdigest()
                kind, position = await frame(BEGIN, {"deviceId": hello["deviceId"], "packageDigest": package_digest, "manifestBase64": base64.b64encode(raw).decode(), "chunkSize": 256, "resume": False})
                assert kind == ACK and position["offset"] == 0
                for offset in range(0, len(payload), 256):
                    chunk = payload[offset:offset + 256]
                    kind, position = await frame(DATA, struct.pack(">II", offset, offset // 256) + hashlib.sha256(chunk).digest() + chunk)
                    assert kind == ACK and position["offset"] == min(offset + 256, len(payload))
                kind, result = await frame(COMMIT, {"deviceId": hello["deviceId"], "packageDigest": package_digest})
                assert kind == ACK and result["firmwareVersion"] == "1.1.0"
                writer.write(b"VERSION\nPING\n")
                await writer.drain()
                assert await reader.readline() == b"FW 1.1.0\n"
                assert await reader.readline() == b"PONG\n"
                assert (tmp_path / f"active-{package_digest}.bin").read_bytes() == payload
            finally:
                writer.close()
                await writer.wait_closed()
    asyncio.run(scenario())


def test_binary_firmware_is_disabled_without_explicit_storage_directory() -> None:
    async def scenario() -> None:
        async with EmulatorServer(EmulatorConfig(port=0)) as server:
            reader, writer = await asyncio.open_connection("127.0.0.1", server.port)
            try:
                writer.write(encode_frame(HELLO, 1, {}))
                await writer.drain()
                _, _, kind, _, _, length = HEADER.unpack(await reader.readexactly(HEADER.size))
                assert kind == ERROR
                assert json.loads(await reader.readexactly(length))["code"] == "DISABLED"
                writer.write(b"VERSION\n")
                await writer.drain()
                assert await reader.readline() == b"FW 1.0.0\n"
            finally:
                writer.close()
                await writer.wait_closed()
    asyncio.run(scenario())
