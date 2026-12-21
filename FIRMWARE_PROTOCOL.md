# Development emulator firmware protocol v1

This protocol transfers real binary files to the independent Python emulator over localhost TCP or explicitly allocated Linux PTYs. Activation changes the emulated version and stores inert bytes; it never executes payloads, flashes memory, or opens a discovered physical port. It is separate from PortScope application updates. Packaged PortScope disables these operations. Production firmware requires a future authenticated protocol and trusted signature verification; SHA-256 alone does not authenticate a publisher.

## Package layout

A `.psfw` file consists of eight ASCII bytes `PSFWPK01`, an unsigned 32-bit big-endian manifest length, that many UTF-8 JSON bytes, then the exact binary payload. Manifest size is 1–8192 bytes; payload size is 1 byte–16 MiB. Trailing bytes and truncated payloads are rejected. Manifest fields are:

```json
{
  "formatVersion": 1,
  "mode": "development-emulator",
  "deviceModel": "PortScope Test Device",
  "hardware": ["1.0"],
  "firmwareVersion": "1.1.0",
  "payloadSize": 262144,
  "sha256": "<64 lowercase hexadecimal characters>",
  "signature": {"algorithm": "none", "keyId": null, "value": null}
}
```

The digest is SHA-256 of payload bytes. `packageDigest` used by the wire protocol is SHA-256 of the entire original file, including header and the original manifest encoding. This binds version and compatibility metadata to recovery identity, even when two packages contain identical payloads. Signature fields are reserved for future ReleaseDock integration; this implementation accepts only explicitly unsigned development fixtures and does not claim signature validation. Other modes/signature schemes fail closed.

The [fixture generator](./emulator/portscope_emulator/firmware_fixtures.py) produces deterministic inert binary data containing non-text bytes. No executable or real hardware firmware is generated. Its outputs represent 1.0.0, 1.1.0, 1.2.0, a corrupted payload and incompatible model metadata.

## Binary frames

All integers are unsigned big-endian. TCP packets, serial reads and writes are not message boundaries. The incremental parser accepts split headers/bodies and several frames in one read.

| Offset | Bytes | Field |
| --- | --- | --- |
| 0 | 4 | ASCII `PSFW` |
| 4 | 1 | Protocol version, `1` |
| 5 | 1 | Operation |
| 6 | 2 | Reserved, zero |
| 8 | 4 | Request ID |
| 12 | 4 | Body length, at most 65,576 bytes |
| 16 | variable | Body |

| Operation | Body / response |
| --- | --- |
| `1 HELLO`, `5 STATUS` | Empty JSON object. Reports development mode, persistent device UUID, model, hardware, active firmware/package digests and optional checkpoint. |
| `2 BEGIN` | JSON `{deviceId, packageDigest, manifestBase64, chunkSize, resume}`. Base64 encodes original manifest bytes only. Compatibility and identity are validated before accepting payload. |
| `3 DATA` | 4-byte payload offset, 4-byte sequence, 32-byte SHA-256 digest of this chunk, then actual binary bytes. |
| `4 COMMIT` | JSON `{deviceId, packageDigest}`. Verifies exact size, complete payload digest and complete package digest before atomic simulated activation. |
| `6 CANCEL` | Same identity JSON. Releases the session lease while retaining its checkpoint. Closing the connection also releases the lease. |
| `128 ACK` | JSON. BEGIN/DATA return `{offset, sequence}` for the *next* confirmed byte/chunk. COMMIT returns `{firmwareVersion, sha256}`. |
| `129 ERROR` | JSON `{code, message}`. A rejection never authorizes activation. |

HELLO/STATUS checkpoint fields are `packageDigest`, `offset`, `sequence`, `chunkSize`. Active metadata also includes `activePackageDigest` and `activeSha256`, so recovery can recognize a completed commit whose acknowledgement was lost.

Chunks are 256–65,536 bytes, except the final partial chunk. Sequence starts at zero. Only one request is pending per connection; correlated late responses cannot satisfy a newer request. Up to two timeout retries reuse the same request ID and bytes. BEGIN, DATA and COMMIT are idempotent for the same transfer; duplicate DATA is accepted only if its sequence, digest and bytes match durable data. Changed duplicates and out-of-order offsets are rejected. No automatic reconnect/resume occurs.

The main-process [binary session](./src/main/services/firmware-session.ts) splits outgoing frames into bounded transport writes, preserving the existing TCP write limit. Frame writes and subsequent acknowledgement waits have separate deadlines. A stalled write closes the connection; a possibly partial frame is never retried. Reply bodies are bounded to 16 KiB. Each session starts with a fresh randomized request-ID range to distinguish delayed serial replies. The Python parser bounds retained input to one maximum frame plus a read. Existing newline-delimited text commands continue through the original device model, including VERSION reflecting the active persisted firmware. The UI uses a separate firmware TCP connection to the same connected external emulator, leaving its text framing independent.

## Persistence and counters

The emulator requires explicit `--firmware-dir`. It locks that local directory against another emulator process, retains a persistent UUID, writes payload bytes and synchronizes them before atomically saving each checkpoint, then acknowledges. Firmware mode reports this UUID through INFO instead of the normal nonpersistent `EMU-001` identity. Activation writes an inert active payload and atomically changes state only after full verification. Filesystem names are fixed or derived from validated digests; no protocol message supplies a path. On startup, unconfirmed trailing payload bytes are truncated to the saved checkpoint.

The [transfer service](./src/main/services/firmware-transfer.ts) streams file reads and writes an atomic local journal after confirmed progress. The in-memory journal advances only after durable replacement succeeds. Both Python and Node retry specific transient Windows replacement errors at most six times, with 310 ms total backoff; persistent errors remain failures and never authorize activation or deletion of the previous checkpoint. Payload progress counts acknowledged bytes saved in the local journal; wire TX counts successful transport writes including framing and retries, and RX counts received frame bytes. Speed and ETA use newly confirmed payload bytes over elapsed time; they exclude resumed bytes and do not model physical UART baud timing. Events retain the latest 100 entries. Buffers, file sizes, retries and request deadlines are bounded.

The local protocol is unauthenticated and intended for a trusted development machine. Its mode/identity handshake is a safety/consistency check, not publisher authentication. Never expose it through a network tunnel or adapt it to undocumented physical hardware.
