# CI and packaging

PortScope is an AI-assisted prototype. The repository owner reported successful previous `Package previews` jobs on Windows x64, Ubuntu Linux x64, macOS Intel x64 and macOS Apple Silicon arm64. These are reported results for the earlier workflow revision. The current update-metadata and dependency changes have not been executed in GitHub Actions during this local task. Workflows build unsigned previews, upload workflow artifacts according to repository access controls, and never publish GitHub releases.

## Workflow architecture

[CI](./.github/workflows/ci.yml) runs on pull requests and pushes to `main` on Windows x64, Ubuntu x64 and macOS arm64. It uses Node.js 24 and `npm ci`, then tests, typechecks, builds and runs the Electron simulator walkthrough. Linux graphical execution uses `xvfb-run`. Discovery is read-only and no hardware fixture is required. Workflow permissions remain `contents: read`.

[Package previews](./.github/workflows/package.yml) uses a manual `workflow_dispatch` trigger and four independent native jobs:

| Runner | Architecture | Distribution artifacts |
| --- | --- | --- |
| `windows-latest` | x64 | NSIS installer and portable executable |
| `ubuntu-latest` | x64 | DEB and AppImage |
| `macos-15-intel` | x64 | DMG and ZIP |
| `macos-15` | arm64 | DMG and ZIP |

Each job installs the lockfile, verifies the actual runner architecture, builds its native distributions, checks that Electron can load the packaged serialport binding and enumerate ports without opening one, then verifies and stages the current artifacts for upload. A failed build, native check, checksum or staging check fails the job. No `continue-on-error` or sandbox bypass is used. Confirm runner availability against GitHub's [hosted runner documentation](https://docs.github.com/en/actions/reference/runners/github-hosted-runners) when maintaining the matrix.

## Linux runner requirements

Both workflows prepare Electron on Linux GitHub-hosted runners before the first Electron execution. [scripts/ci-linux-sandbox.sh](./scripts/ci-linux-sandbox.sh) runs the installed `install-electron` command, verifies that the sandbox helper is a regular executable inside that installed distribution, downloads the corresponding official Electron archive and checksum list, and compares the helper against the verified archive. It then rechecks the open file as root without following symlinks, sets root ownership and mode `4755`, and verifies the result.

This requires network access to official Electron GitHub releases, `curl`, `unzip`, `sha256sum`, Python 3 at `/usr/bin/python3`, and passwordless `sudo`, as available on the intended ephemeral hosted runner. The setup refuses local and self-hosted execution; it never changes production-machine permissions. Any download, validation or permission failure stops the job. Xvfb remains enabled, as do Electron sandboxing, context isolation and native verification. The owner-reported successful Ubuntu preview run followed this fix; current revision execution must still be verified separately.

## Triggering and downloading

Once the reviewed changes are committed and pushed by the repository owner and the default branch contains the workflow, open **Actions → Package previews → Run workflow**, select the branch and run it. No push, tag or public release is created by local packaging commands. In a completed workflow run, download the desired platform bundle from its **Artifacts** section. Retention and download access depend on repository settings and GitHub policy.

Artifacts are named `PortScope-windows-x64`, `PortScope-linux-x64`, `PortScope-mac-x64` and `PortScope-mac-arm64`. Distribution filenames include version, operating system and target architecture. Linux's x64 DEB filename uses `amd64`; AppImage uses `x86_64`. Windows retains `SHA256SUMS.txt`; the other jobs use `SHA256SUMS-linux-x64.txt`, `SHA256SUMS-mac-x64.txt` and `SHA256SUMS-mac-arm64.txt`.

## Update metadata and integrity

[electron-builder.yml](./electron-builder.yml) configures the fixed public GitHub repository `3ayomidepeter/portscope` for metadata generation. [scripts/package.cjs](./scripts/package.cjs) always sets `publish: 'never'` and strips signing credentials for these unsigned previews. This configuration generates update resources and channel YAML without creating releases or uploading to GitHub Releases.

The Windows upload includes its NSIS installer, portable executable, `latest.yml`, NSIS blockmap and SHA-256 manifest. Linux includes both distributions and `latest-linux.yml`; the AppImage blockmap is embedded. Each macOS upload contains its DMG and ZIP, their blockmaps, and its unique channel metadata: `latest-x64-mac.yml` or `latest-arm64-mac.yml`. The production provider uses matching architecture channels, preventing Intel and Apple Silicon metadata collisions. The packaged internal `app-update.yml` remains inside the application resources.

[scripts/build-with-artifacts.cjs](./scripts/build-with-artifacts.cjs) captures public builder artifact events through finalization, including late channel YAML. [scripts/update-artifacts.cjs](./scripts/update-artifacts.cjs) validates every required current-build metadata reference, release version, SHA-512 value and optional byte size. Missing expected distributions or blockmaps fail packaging. [scripts/checksums.cjs](./scripts/checksums.cjs) includes those validated supporting files in the current invocation's manifest. [scripts/stage-artifacts.cjs](./scripts/stage-artifacts.cjs) rechecks SHA-256 and metadata references, then copies only manifest-listed files to the upload directory. Stale releases, unpacked directories, previous checksum files and temporary build outputs are excluded. Preserve metadata, matching filenames and supporting files together for any future release review.

SHA-256 manifests and updater SHA-512 values check content integrity; they are not digital signatures or independent evidence of publisher authenticity. Production installation remains disabled until trusted release and signing requirements are fulfilled. The new metadata behavior is locally testable with representative fixtures and Windows artifacts; macOS and Linux execution of this revision requires their native jobs. See [PACKAGING.md](./PACKAGING.md), [UPDATES.md](./UPDATES.md) and [END_TO_END_TESTING.md](./END_TO_END_TESTING.md).

## Native dependencies and release prerequisites

`npmRebuild: false` relies on serialport's corresponding Node-API prebuild for each native runner. The packaged binding test fails if loading or enumeration fails. These checks do not establish physical communication, installer correctness, notarization or signature validity. Review native dependency compatibility again whenever Electron, serialport or target architectures change.

Before a future publishing workflow is added, review current production and development audit results, build inputs, signing credentials and publisher verification. Configure protected environments, least-privilege publishing credentials, secure certificate/private-key storage, Windows timestamping, and Apple Developer ID signing, hardened runtime, notarization and stapling. Validate signatures, installs, upgrades and uninstall on clean machines. A separately reviewed release pipeline must intentionally enable signing and publishing; merely adding credentials to the preview workflow does neither. Never commit certificates or tokens, and never publish these unsigned previews as production updates.

No current workflow creates public releases, signs production updates, installs updates, pushes Git tags or deploys automatic application updates. Workflow artifact generation and download are separate from release publishing. Exact local commands, completed exit codes and outstanding platform verification belong in the current implementation report, rather than being inferred from prior workflow success.

## Separate signing gates

The Phase 8A local candidate commands, `release:win` and `release:mac`, do not change the existing four-target preview workflow or grant it signing credentials. They require explicit legitimate identities and fail on missing credentials or invalid signatures. A future protected release workflow must call these gates with narrowly scoped secret access and retain signature evidence, update metadata and all referenced final artifacts. It must separately authorize any publication; no release workflow is added or run here.

[SIGNING.md](./SIGNING.md) covers secure storage, timestamping, notarization, renewal and the installed updater's compatibility behavior. [RELEASE_READINESS.md](./RELEASE_READINESS.md) records the remaining disposable Windows lab and native-platform acceptance requirements. Neither a passed preview job nor a locally trusted development certificate proves a publicly trusted installed upgrade.
