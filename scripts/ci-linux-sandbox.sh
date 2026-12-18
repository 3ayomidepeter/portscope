#!/usr/bin/env bash
set -euo pipefail

# Never alter a developer's machine or a persistent/self-hosted runner.
if [[ "${GITHUB_ACTIONS:-}" != true || "${RUNNER_OS:-}" != Linux || "${RUNNER_ENVIRONMENT:-}" != github-hosted ]]; then
  echo 'Linux sandbox setup is restricted to GitHub-hosted Actions runners.' >&2
  exit 1
fi

workspace="$(realpath -e -- "${GITHUB_WORKSPACE:?}")"
if [[ "$(pwd -P)" != "$workspace" ]]; then
  echo 'Sandbox setup must run from the checked-out workspace.' >&2
  exit 1
fi

# npm ci can skip Electron's binary download; ensure the installed package has it.
npx --no-install install-electron

for component in node_modules node_modules/electron node_modules/electron/dist node_modules/electron/dist/chrome-sandbox; do
  if [[ -L "$workspace/$component" ]]; then
    echo "Refusing symlink in Electron distribution: $component" >&2
    exit 1
  fi
done
helper="$workspace/node_modules/electron/dist/chrome-sandbox"
if [[ ! -f "$helper" || ! -x "$helper" || "$(realpath -e -- "$helper")" != "$helper" || "$(stat -c '%h' -- "$helper")" != 1 ]]; then
  echo 'Electron sandbox helper is not a trusted regular executable at the expected path.' >&2
  exit 1
fi

# Compare the installed helper with the official, checksum-verified Electron archive.
version="$(node -p "require('./node_modules/electron/package.json').version")"
arch="$(node -p 'process.arch')"
if [[ ! "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ || ( "$arch" != x64 && "$arch" != arm64 ) ]]; then
  echo "Unsupported Electron version or architecture: $version/$arch" >&2
  exit 1
fi
archive="electron-v${version}-linux-${arch}.zip"
base="https://github.com/electron/electron/releases/download/v${version}"
temporary="$(mktemp -d "${RUNNER_TEMP:?}/portscope-electron-XXXXXX")"
trap 'rm -rf -- "$temporary"' EXIT
curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --retry 3 "$base/SHASUMS256.txt" -o "$temporary/SHASUMS256.txt"
curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --retry 3 "$base/$archive" -o "$temporary/$archive"
expected="$(awk -v name="$archive" '{ filename=$2; sub(/^\*/, "", filename); if (filename == name) print $1 }' "$temporary/SHASUMS256.txt")"
if [[ ! "$expected" =~ ^[a-fA-F0-9]{64}$ ]]; then
  echo 'Official Electron archive checksum is missing or ambiguous.' >&2
  exit 1
fi
if ! printf '%s  %s\n' "$expected" "$temporary/$archive" | sha256sum --check --status; then
  echo 'Official Electron archive checksum verification failed.' >&2
  exit 1
fi
official_helper="$(unzip -p "$temporary/$archive" chrome-sandbox | sha256sum | cut -d ' ' -f1)"
installed_helper="$(sha256sum -- "$helper" | cut -d ' ' -f1)"
if [[ "$official_helper" != "$installed_helper" ]]; then
  echo 'Installed sandbox helper differs from the official Electron distribution.' >&2
  exit 1
fi

# Recheck and modify the already-open file as root, without following a swapped symlink.
sudo -n /usr/bin/python3 -I - "$helper" "$official_helper" <<'PY'
import hashlib
import os
import stat
import sys

filename, expected_hash = sys.argv[1:]
fd = os.open(filename, os.O_RDONLY | os.O_NOFOLLOW)
try:
    before = os.fstat(fd)
    if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1:
        raise RuntimeError('Sandbox helper is not a single-link regular file')
    digest = hashlib.sha256()
    while True:
        chunk = os.read(fd, 1024 * 1024)
        if not chunk:
            break
        digest.update(chunk)
    if digest.hexdigest() != expected_hash:
        raise RuntimeError('Sandbox helper changed before ownership update')
    os.fchown(fd, 0, 0)
    os.fchmod(fd, 0o4755)
    after = os.fstat(fd)
    current = os.stat(filename, follow_symlinks=False)
    if (after.st_dev, after.st_ino) != (current.st_dev, current.st_ino):
        raise RuntimeError('Sandbox helper path changed during ownership update')
    if (after.st_uid, after.st_gid, stat.S_IMODE(after.st_mode), after.st_nlink) != (0, 0, 0o4755, 1):
        raise RuntimeError('Sandbox helper ownership or mode is incorrect')
finally:
    os.close(fd)
PY
if [[ -L "$helper" || ! -f "$helper" || "$(realpath -e -- "$helper")" != "$helper" || "$(stat -c '%u:%g:%a:%h' -- "$helper")" != '0:0:4755:1' ]]; then
  echo 'Electron sandbox helper ownership or permissions are incorrect.' >&2
  exit 1
fi
echo 'Verified official Electron sandbox helper with root ownership and mode 4755.'
