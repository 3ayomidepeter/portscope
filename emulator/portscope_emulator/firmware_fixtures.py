"""Generate inert, unsigned development-only PSFW packages; never executable code."""

import argparse
import hashlib
import json
from pathlib import Path

from .firmware import MAX_PAYLOAD, MODE, MODEL, json_bytes, package_header


def make_package(version: str, size: int = 262144, *, model: str = MODEL, corrupt: bool = False) -> bytes:
    if type(size) is not int or not 1 <= size <= MAX_PAYLOAD:
        raise ValueError(f"Fixture size must be from 1 to {MAX_PAYLOAD}")
    # Repeated deterministic test bytes include NUL/newlines/0xff and framing
    # magic, making accidental text or read-boundary assumptions observable.
    block = b"INERT PORTSCOPE DEVELOPMENT FIXTURE\x00PSFW\n\r\xff" + version.encode("ascii") + bytes(range(256))
    payload = (block * ((size + len(block) - 1) // len(block)))[:size]
    manifest = json_bytes({
        "formatVersion": 1, "mode": MODE, "deviceModel": model, "hardware": ["1.0"],
        "firmwareVersion": version, "payloadSize": size, "sha256": hashlib.sha256(payload).hexdigest(),
        "signature": {"algorithm": "none", "keyId": None, "value": None},
    })
    if corrupt:
        payload = payload[:-1] + bytes((payload[-1] ^ 1,))
    return package_header(manifest) + payload


def generate(output: Path, size: int = 262144) -> list[dict[str, object]]:
    output.mkdir(parents=True, exist_ok=True)
    packages = [(f"firmware-{version}.psfw", make_package(version, size)) for version in ("1.0.0", "1.1.0", "1.2.0")]
    packages.extend([
        ("firmware-corrupted.psfw", make_package("1.2.0", size, corrupt=True)),
        ("firmware-incompatible.psfw", make_package("1.2.0", size, model="Incompatible Test Model")),
    ])
    result = []
    for name, payload in packages:
        target = output / name
        if target.is_symlink():
            raise ValueError("Fixture destination must not be a symbolic link")
        target.write_bytes(payload)
        result.append({"file": str(target.resolve()), "bytes": len(payload), "sha256": hashlib.sha256(payload).hexdigest(), "mode": MODE})
    return result


def main() -> int:
    parser = argparse.ArgumentParser(description="Generate unsigned, inert development emulator firmware fixtures.")
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--size", type=int, default=262144)
    arguments = parser.parse_args()
    try:
        results = generate(arguments.output, arguments.size)
    except (OSError, ValueError) as error:
        parser.error(str(error))
    print(json.dumps(results, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
