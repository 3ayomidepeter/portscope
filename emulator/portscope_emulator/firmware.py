"""Development-only inert firmware storage and bounded binary framing.

No transferred content is imported, executed, or written to a device. Filesystem
names are fixed or derived from validated digests, never supplied by a client.
"""

import asyncio
import base64
import hashlib
import json
import os
import re
import struct
import time
import uuid
from pathlib import Path
from typing import Any

from .config import MAX_REQUEST_BYTES, EmulatorConfig
from .faults import ResponseWriter, transmit

PACKAGE_MAGIC = b"PSFWPK01"
FRAME_MAGIC = b"PSFW"
MAX_MANIFEST = 8192
MAX_PAYLOAD = 16 * 1024 * 1024
MAX_BODY = 65576
HEADER = struct.Struct(">4sBBHII")
HELLO, BEGIN, DATA, COMMIT, STATUS, CANCEL = range(1, 7)
ACK, ERROR = 128, 129
MODEL = "PortScope Test Device"
HARDWARE = "1.0"
MODE = "development-emulator"
_WINDOWS_REPLACE_RETRY = os.name == "nt"


def atomic_replace(source: Path, destination: Path) -> None:
    """Retry bounded Windows sharing/access collisions without changing permissions.

    Windows may transiently deny replacing an existing file while another
    handle has it open without delete-sharing. The actor cannot be inferred
    from WinError 5 alone. Persistent denial is still a storage failure, and
    the original destination remains in place until a replacement succeeds.
    """
    delays = (0.01, 0.02, 0.04, 0.08, 0.16)
    for attempt in range(len(delays) + 1):
        try:
            os.replace(source, destination)
            return
        except OSError as error:
            if not _WINDOWS_REPLACE_RETRY or getattr(error, "winerror", None) not in (5, 32, 33) or attempt == len(delays):
                raise
            # At most 310 ms of extra blocking in the exceptional Windows path.
            # Request processing stays serialized and no ACK advances early.
            time.sleep(delays[attempt])


class FirmwareError(ValueError):
    def __init__(self, code: str, message: str) -> None:
        self.code = code
        super().__init__(message)


def json_bytes(value: Any) -> bytes:
    return json.dumps(value, separators=(",", ":"), ensure_ascii=True).encode("utf-8")


def _no_duplicates(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("Duplicate JSON field")
        result[key] = value
    return result


def json_object(payload: bytes, maximum: int = MAX_MANIFEST) -> dict[str, Any]:
    try:
        if len(payload) > maximum:
            raise ValueError("JSON object is too large")
        value = json.loads(payload.decode("utf-8", errors="strict"), object_pairs_hook=_no_duplicates)
        if type(value) is not dict:
            raise ValueError("Expected a JSON object")
        return value
    except (UnicodeError, ValueError, RecursionError) as error:
        raise FirmwareError("INVALID_METADATA", str(error)) from error


def digest_string(value: object) -> bool:
    return type(value) is str and re.fullmatch(r"[0-9a-f]{64}", value) is not None


def parse_manifest(raw: bytes) -> dict[str, Any]:
    manifest = json_object(raw)
    expected = {"formatVersion", "mode", "deviceModel", "hardware", "firmwareVersion", "payloadSize", "sha256", "signature"}
    if set(manifest) != expected:
        raise FirmwareError("INVALID_METADATA", "Manifest fields do not match package format version 1")
    if type(manifest["formatVersion"]) is not int or manifest["formatVersion"] != 1 or manifest["mode"] != MODE:
        raise FirmwareError("DEVELOPMENT_ONLY", "Only explicitly unsigned development emulator packages are accepted")
    if type(manifest["deviceModel"]) is not str or not 1 <= len(manifest["deviceModel"]) <= 128 or any(ord(c) < 32 for c in manifest["deviceModel"]):
        raise FirmwareError("INVALID_METADATA", "Invalid device model")
    hardware = manifest["hardware"]
    if type(hardware) is not list or not 1 <= len(hardware) <= 16 or any(type(item) is not str or re.fullmatch(r"[A-Za-z0-9._-]{1,32}", item) is None for item in hardware):
        raise FirmwareError("INVALID_METADATA", "Invalid hardware compatibility list")
    if len(set(hardware)) != len(hardware):
        raise FirmwareError("INVALID_METADATA", "Duplicate hardware compatibility")
    if type(manifest["firmwareVersion"]) is not str or re.fullmatch(r"(0|[1-9][0-9]{0,4})\.(0|[1-9][0-9]{0,4})\.(0|[1-9][0-9]{0,4})", manifest["firmwareVersion"]) is None:
        raise FirmwareError("INVALID_METADATA", "Firmware version must be a bounded semantic release version")
    if type(manifest["payloadSize"]) is not int or not 1 <= manifest["payloadSize"] <= MAX_PAYLOAD or not digest_string(manifest["sha256"]):
        raise FirmwareError("INVALID_METADATA", "Invalid payload size or digest")
    if manifest["signature"] != {"algorithm": "none", "keyId": None, "value": None}:
        raise FirmwareError("DEVELOPMENT_ONLY", "Trusted production signature verification is not implemented; production packages are rejected")
    return manifest


def package_header(manifest: bytes) -> bytes:
    return PACKAGE_MAGIC + struct.pack(">I", len(manifest)) + manifest


def encode_frame(kind: int, request_id: int, body: bytes | dict[str, Any]) -> bytes:
    payload = json_bytes(body) if isinstance(body, dict) else body
    if len(payload) > MAX_BODY:
        raise FirmwareError("INVALID_FRAME", "Frame body is too large")
    return HEADER.pack(FRAME_MAGIC, 1, kind, 0, request_id, len(payload)) + payload


class Multiplexer:
    """Incremental text/frame decoder; never assumes TCP/PTY read boundaries."""

    def __init__(self) -> None:
        self.pending = bytearray()

    def feed(self, chunk: bytes) -> list[tuple[int, int, bytes]]:
        # The callers read at most 4096 bytes. A maximum-sized frame plus one
        # read is the only retained input; decoded requests are processed in order.
        if len(self.pending) + len(chunk) > MAX_BODY + HEADER.size + 4096:
            raise FirmwareError("INVALID_FRAME", "Input buffer limit exceeded")
        self.pending.extend(chunk)
        messages: list[tuple[int, int, bytes]] = []
        while self.pending:
            prefix_length = min(len(self.pending), len(FRAME_MAGIC))
            if self.pending[:prefix_length] == FRAME_MAGIC[:prefix_length]:
                if len(self.pending) < HEADER.size:
                    break
                magic, version, kind, reserved, request_id, length = HEADER.unpack(self.pending[:HEADER.size])
                if version != 1 or reserved != 0 or kind not in (HELLO, BEGIN, DATA, COMMIT, STATUS, CANCEL) or length > MAX_BODY:
                    raise FirmwareError("INVALID_FRAME", "Invalid binary frame header")
                if len(self.pending) < HEADER.size + length:
                    break
                messages.append((kind, request_id, bytes(self.pending[HEADER.size:HEADER.size + length])))
                del self.pending[:HEADER.size + length]
            else:
                newline = self.pending.find(b"\n")
                if newline < 0:
                    if len(self.pending) > MAX_REQUEST_BYTES:
                        raise FirmwareError("MESSAGE_TOO_LONG", "Text request is too long")
                    break
                if newline > MAX_REQUEST_BYTES:
                    raise FirmwareError("MESSAGE_TOO_LONG", "Text request is too long")
                messages.append((0, 0, bytes(self.pending[:newline])))
                del self.pending[:newline + 1]
        return messages


class FirmwareStore:
    """One explicit emulator directory, one process lock, durable checkpoints."""

    def __init__(self, directory: str | Path) -> None:
        supplied = Path(directory).absolute()
        if supplied.is_symlink():
            raise ValueError("Firmware directory must not be a symbolic link")
        supplied.mkdir(parents=True, exist_ok=True)
        self.directory = supplied.resolve(strict=True)
        self.lock = asyncio.Lock()
        self.owner: object | None = None
        self._lock_file = self._path("store.lock").open("a+b")
        self._closed = False
        try:
            if os.name == "nt":
                import msvcrt
                self._lock_file.seek(0)
                if self._lock_file.read(1) == b"":
                    self._lock_file.write(b"0")
                    self._lock_file.flush()
                self._lock_file.seek(0)
                msvcrt.locking(self._lock_file.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(self._lock_file.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            state_path = self._path("state.json")
            if state_path.exists():
                if state_path.stat().st_size > 32768:
                    raise ValueError("Firmware state is too large")
                self.state = json_object(state_path.read_bytes(), 32768)
                self._validate_state()
            else:
                self.state = {"storeVersion": 1, "deviceId": str(uuid.uuid4()), "firmwareVersion": "1.0.0", "activePackageDigest": None, "activeSha256": None, "checkpoint": None}
                self._save()
            checkpoint = self.state["checkpoint"]
            if checkpoint is not None:
                pending = self._path("pending.bin")
                if not pending.is_file() or pending.stat().st_size < checkpoint["offset"]:
                    raise ValueError("Checkpoint payload is missing or truncated")
                # A crash may leave durable bytes beyond the last acknowledged
                # checkpoint. They were never confirmed and must be retransmitted.
                with pending.open("r+b") as stream:
                    stream.truncate(checkpoint["offset"])
                    stream.flush()
                    os.fsync(stream.fileno())
        except BaseException:
            self._lock_file.close()
            raise

    def _path(self, name: str) -> Path:
        target = self.directory / name
        if target.is_symlink() or target.parent != self.directory:
            raise ValueError("Unsafe firmware storage path")
        return target

    def _directory_sync(self) -> None:
        if os.name != "nt":
            descriptor = os.open(self.directory, os.O_RDONLY)
            try:
                os.fsync(descriptor)
            finally:
                os.close(descriptor)

    def _atomic(self, name: str, payload: bytes) -> None:
        temporary = self._path(name + ".tmp")
        with temporary.open("wb") as stream:
            stream.write(payload)
            stream.flush()
            os.fsync(stream.fileno())
        atomic_replace(temporary, self._path(name))
        self._directory_sync()

    def _save(self) -> None:
        try:
            self._atomic("state.json", json_bytes(self.state))
        except OSError:
            # Failed persistence must never expose an in-memory offset ahead
            # of the durable checkpoint. A retransmission overwrites any tail.
            persisted = self._path("state.json")
            if persisted.exists():
                self.state = json_object(persisted.read_bytes(), 32768)
            raise

    def _validate_state(self) -> None:
        state = self.state
        if set(state) != {"storeVersion", "deviceId", "firmwareVersion", "activePackageDigest", "activeSha256", "checkpoint"} or state["storeVersion"] != 1:
            raise ValueError("Invalid firmware store version")
        if str(uuid.UUID(state["deviceId"])) != state["deviceId"]:
            raise ValueError("Invalid firmware device identity")
        if not isinstance(state["firmwareVersion"], str) or re.fullmatch(r"[0-9]{1,5}\.[0-9]{1,5}\.[0-9]{1,5}", state["firmwareVersion"]) is None:
            raise ValueError("Invalid stored firmware version")
        for field in ("activePackageDigest", "activeSha256"):
            if state[field] is not None and not digest_string(state[field]):
                raise ValueError("Invalid active package identity")
        if (state["activePackageDigest"] is None) != (state["activeSha256"] is None):
            raise ValueError("Incomplete active package identity")
        if state["activePackageDigest"] is not None:
            active = self._path(f"active-{state['activePackageDigest']}.bin")
            if not active.is_file() or not 1 <= active.stat().st_size <= MAX_PAYLOAD or self._hash_file(active) != state["activeSha256"]:
                raise ValueError("Active inert firmware payload failed integrity verification")
        checkpoint = state["checkpoint"]
        if checkpoint is not None:
            if type(checkpoint) is not dict or set(checkpoint) != {"packageDigest", "manifestBase64", "chunkSize", "offset", "sequence"}:
                raise ValueError("Invalid persisted checkpoint")
            self._decode_manifest(checkpoint["manifestBase64"])
            if not digest_string(checkpoint["packageDigest"]) or type(checkpoint["chunkSize"]) is not int or not 256 <= checkpoint["chunkSize"] <= 65536:
                raise ValueError("Invalid persisted package or chunk size")
            manifest = self._decode_manifest(checkpoint["manifestBase64"])[1]
            offset, sequence = checkpoint["offset"], checkpoint["sequence"]
            if type(offset) is not int or not 0 <= offset <= manifest["payloadSize"] or type(sequence) is not int or sequence != (offset + checkpoint["chunkSize"] - 1) // checkpoint["chunkSize"]:
                raise ValueError("Invalid persisted checkpoint offset")
            if offset != manifest["payloadSize"] and offset % checkpoint["chunkSize"]:
                raise ValueError("Unaligned persisted checkpoint")

    @staticmethod
    def _hash_file(path: Path, prefix: bytes = b"") -> str:
        digest = hashlib.sha256(prefix)
        with path.open("rb") as stream:
            while chunk := stream.read(65536):
                digest.update(chunk)
        return digest.hexdigest()

    @staticmethod
    def _decode_manifest(value: object) -> tuple[bytes, dict[str, Any]]:
        try:
            if type(value) is not str or len(value) > 10924:
                raise ValueError("Invalid manifest encoding")
            raw = base64.b64decode(value, validate=True)
        except (ValueError, TypeError) as error:
            raise FirmwareError("INVALID_METADATA", "Invalid manifest encoding") from error
        return raw, parse_manifest(raw)

    def information(self) -> dict[str, Any]:
        checkpoint = self.state["checkpoint"]
        return {
            "mode": MODE, "deviceId": self.state["deviceId"], "deviceModel": MODEL,
            "hardwareRevision": HARDWARE, "firmwareVersion": self.state["firmwareVersion"],
            "activePackageDigest": self.state["activePackageDigest"], "activeSha256": self.state["activeSha256"],
            "checkpoint": None if checkpoint is None else {key: checkpoint[key] for key in ("packageDigest", "offset", "sequence", "chunkSize")},
        }

    def release(self, owner: object) -> None:
        if self.owner is owner:
            self.owner = None

    def close(self) -> None:
        if not self._closed:
            self._closed = True
            self.owner = None
            self._lock_file.close()

    def _identity(self, request: dict[str, Any]) -> None:
        if request.get("deviceId") != self.state["deviceId"]:
            raise FirmwareError("IDENTITY_MISMATCH", "Device identity does not match this emulator")
        if not digest_string(request.get("packageDigest")):
            raise FirmwareError("INVALID_METADATA", "Invalid package digest")

    def _checkpoint(self, owner: object) -> dict[str, Any]:
        if self.owner is not owner:
            raise FirmwareError("TRANSFER_NOT_OWNED", "BEGIN or resume the exact package on this connection first")
        checkpoint = self.state["checkpoint"]
        if checkpoint is None:
            raise FirmwareError("NO_TRANSFER", "No pending firmware transfer")
        return checkpoint

    @staticmethod
    def _position(checkpoint: dict[str, Any]) -> dict[str, int]:
        return {"offset": checkpoint["offset"], "sequence": checkpoint["sequence"]}

    def request(self, kind: int, body: bytes, owner: object) -> dict[str, Any]:
        if self._closed:
            raise FirmwareError("DISABLED", "Firmware storage is closed")
        if kind in (HELLO, STATUS):
            request = json_object(body)
            if request:
                raise FirmwareError("INVALID_METADATA", "HELLO and STATUS require an empty object")
            return self.information()
        if kind == BEGIN:
            request = json_object(body, 16384)
            if set(request) != {"deviceId", "packageDigest", "manifestBase64", "chunkSize", "resume"} or type(request["resume"]) is not bool:
                raise FirmwareError("INVALID_METADATA", "Invalid transfer initialization")
            self._identity(request)
            raw, manifest = self._decode_manifest(request["manifestBase64"])
            if manifest["deviceModel"] != MODEL or HARDWARE not in manifest["hardware"]:
                raise FirmwareError("INCOMPATIBLE", "Package does not support this emulator model and hardware")
            chunk_size = request["chunkSize"]
            if type(chunk_size) is not int or not 256 <= chunk_size <= 65536:
                raise FirmwareError("INVALID_METADATA", "Chunk size must be from 256 to 65536 bytes")
            if self.owner is not None and self.owner is not owner:
                raise FirmwareError("BUSY", "Another connection owns this transfer")
            checkpoint = self.state["checkpoint"]
            if checkpoint is not None:
                if not request["resume"] and self.owner is not owner:
                    raise FirmwareError("CHECKPOINT_EXISTS", "Resume or discard the existing transfer explicitly")
                if any(checkpoint[key] != request[key] for key in ("packageDigest", "manifestBase64", "chunkSize")):
                    raise FirmwareError("PACKAGE_MISMATCH", "Existing checkpoint belongs to a different package or chunk size")
            else:
                if request["resume"]:
                    raise FirmwareError("NO_TRANSFER", "No checkpoint exists for this package")
                self._atomic("pending.bin", b"")
                checkpoint = {"packageDigest": request["packageDigest"], "manifestBase64": request["manifestBase64"], "chunkSize": chunk_size, "offset": 0, "sequence": 0}
                self.state["checkpoint"] = checkpoint
                self._save()
            self.owner = owner
            return self._position(checkpoint)
        if kind == DATA:
            checkpoint = self._checkpoint(owner)
            if len(body) <= 40:
                raise FirmwareError("INVALID_FRAME", "DATA requires offset, sequence, SHA-256 and payload")
            offset, sequence = struct.unpack(">II", body[:8])
            digest, payload = body[8:40], body[40:]
            manifest = self._decode_manifest(checkpoint["manifestBase64"])[1]
            if len(payload) > checkpoint["chunkSize"] or offset + len(payload) > manifest["payloadSize"] or len(payload) != min(checkpoint["chunkSize"], manifest["payloadSize"] - offset):
                raise FirmwareError("INVALID_CHUNK", "Chunk length is inconsistent with the agreed package")
            if hashlib.sha256(payload).digest() != digest:
                raise FirmwareError("CHUNK_INTEGRITY", "Chunk digest does not match bytes")
            if offset < checkpoint["offset"]:
                if offset % checkpoint["chunkSize"] or sequence != offset // checkpoint["chunkSize"] or offset + len(payload) > checkpoint["offset"]:
                    raise FirmwareError("SEQUENCE_MISMATCH", "Duplicate chunk has an invalid sequence or offset")
                with self._path("pending.bin").open("rb") as stream:
                    stream.seek(offset)
                    if stream.read(len(payload)) != payload:
                        raise FirmwareError("CHUNK_INTEGRITY", "Duplicate chunk differs from durable bytes")
                return self._position(checkpoint)
            if offset != checkpoint["offset"] or sequence != checkpoint["sequence"]:
                raise FirmwareError("SEQUENCE_MISMATCH", "Chunk does not match the confirmed checkpoint")
            with self._path("pending.bin").open("r+b") as stream:
                stream.seek(offset)
                stream.write(payload)
                stream.flush()
                os.fsync(stream.fileno())
            checkpoint["offset"] += len(payload)
            checkpoint["sequence"] += 1
            self._save()
            return self._position(checkpoint)
        if kind in (COMMIT, CANCEL):
            request = json_object(body)
            if set(request) != {"deviceId", "packageDigest"}:
                raise FirmwareError("INVALID_METADATA", "Invalid package identity")
            self._identity(request)
            if kind == COMMIT and self.state["activePackageDigest"] == request["packageDigest"] and self.state["checkpoint"] is None:
                return {"firmwareVersion": self.state["firmwareVersion"], "sha256": self.state["activeSha256"]}
            checkpoint = self._checkpoint(owner)
            if checkpoint["packageDigest"] != request["packageDigest"]:
                raise FirmwareError("PACKAGE_MISMATCH", "Package does not match the checkpoint")
            if kind == CANCEL:
                self.release(owner)
                return self._position(checkpoint)
            raw, manifest = self._decode_manifest(checkpoint["manifestBase64"])
            if checkpoint["offset"] != manifest["payloadSize"]:
                raise FirmwareError("INCOMPLETE", "Cannot activate an incomplete payload")
            pending = self._path("pending.bin")
            if pending.stat().st_size != manifest["payloadSize"] or self._hash_file(pending) != manifest["sha256"] or self._hash_file(pending, package_header(raw)) != request["packageDigest"]:
                raise FirmwareError("PACKAGE_INTEGRITY", "Complete payload or package digest failed verification")
            active = self._path(f"active-{request['packageDigest']}.bin")
            # Copy preserves the pending checkpoint if the process dies before
            # the atomic state switch. The previous active blob is still intact.
            with pending.open("rb") as source, self._path(active.name + ".tmp").open("wb") as target:
                while chunk := source.read(65536):
                    target.write(chunk)
                target.flush()
                os.fsync(target.fileno())
            atomic_replace(self._path(active.name + ".tmp"), active)
            self._directory_sync()
            previous = self.state["activePackageDigest"]
            self.state.update(firmwareVersion=manifest["firmwareVersion"], activePackageDigest=request["packageDigest"], activeSha256=manifest["sha256"], checkpoint=None)
            self._save()
            self.release(owner)
            pending.unlink(missing_ok=True)
            if previous and previous != request["packageDigest"]:
                self._path(f"active-{previous}.bin").unlink(missing_ok=True)
            return {"firmwareVersion": manifest["firmwareVersion"], "sha256": manifest["sha256"]}
        raise FirmwareError("INVALID_FRAME", "Unsupported firmware message type")


async def process_frame(
    store: FirmwareStore | None, kind: int, request_id: int, body: bytes,
    owner: object, writer: ResponseWriter, config: EmulatorConfig,
) -> bool:
    try:
        if store is None:
            raise FirmwareError("DISABLED", "Start this controlled emulator with --firmware-dir to enable inert development transfers")
        async with store.lock:
            response = store.request(kind, body, owner)
        payload = encode_frame(ACK, request_id, response)
    except (FirmwareError, OSError) as error:
        payload = encode_frame(ERROR, request_id, {"code": error.code if isinstance(error, FirmwareError) else "STORAGE_ERROR", "message": str(error)[:512]})
    return await transmit(writer, payload, config)
