# PortScope application updates

PortScope is an AI-assisted prototype. This system updates the desktop application, never device firmware. A real `electron-updater` provider and a development simulator are implemented. Production installation remains disabled: the project has no approved signed release pipeline. Preview packages are unsigned and must be updated manually.

## Architecture and lifecycle

Settings calls the narrow typed [preload bridge](./src/preload/index.ts). [Update IPC](./src/main/ipc/updates.ts) validates the owning main frame, argument count and types. The renderer cannot choose a provider, URL, channel, cache location, executable, signing policy or credentials. A native main-process confirmation dialog precedes an installation request. Only one confirmation can be pending; checks/downloads cannot replace its selected update while it is open. Closing the window invalidates a late confirmation, and cancellation or dialog failure releases the operation lock.

The [provider factory](./src/main/services/update-provider-factory.ts) uses a development mock only when Electron reports an unpackaged application. Packaged builds select a real platform provider using the build-time distribution marker and runtime format; unknown distributions fail closed to manual updates. The public source is fixed to the GitHub repository `3ayomidepeter/portscope`. macOS channels are `latest-x64` and `latest-arm64`; the other supported providers use `latest`.

The [production service](./src/main/services/production-updates.ts) owns operation state, a cancellation token and its event listeners. Typical transitions are:

| Operation | Result |
| --- | --- |
| Check from idle, available, up-to-date or error | Checking, then available, up-to-date or error |
| Explicit permitted download | Downloading, then downloaded or ready |
| Cancel download | Cancelling until upstream cleanup completes, then available |
| Failed or interrupted download | Error; a fresh check and explicit download are required |
| Confirm an approved installation | Verify again, recheck device activity, then request restart |
| Unsupported distribution | Unsupported with manual guidance |
| Window shutdown | Disable that window's controller and cancel its download; macOS retains one application-wide updater until quit |

No operation automatically retries or installs. Concurrent checks, downloads and installations are rejected. Cancellation keeps the request lock until upstream networking and cache cleanup settle. A generation guard prevents late results after disposal from changing state. Only service-owned listeners are removed; electron-updater's own error handler remains attached for late errors from cancelled requests.

macOS's native updater is a global Electron object. [ApplicationUpdates](./src/main/services/application-updates.ts) keeps one underlying macOS updater and service for the application's lifetime, with disposable window-specific access. Reopening a window cannot create another set of native updater listeners or race a pending check/download. A closed window receives only disabled snapshots. Closing the last window cancels a download; a new window remains locked until that cancellation drains. Device-session guards include a closing window until its disconnect completes. Actual application quit disposes the shared controller. Windows and Linux retain their existing window-owned controller lifecycle.

Version checks use the installed updater's semantic version implementation. Equal versions, downgrades and prereleases are not offered. Release metadata must contain bounded, well-formed file entries and SHA-512 digests. PortScope accepts generated artifact basenames only; URLs, paths, encoded traversal, query strings and fragments in artifact references are rejected. Release notes are bounded and rendered as text, never HTML.

## Security policies

Policies are selected in main-process code, never through IPC or user-controlled environment variables:

| Policy | Downloads | Installation |
| --- | --- | --- |
| Disabled, used by current packaged previews | Checks work; downloads are blocked pending signing/trust approval | Always blocked |
| Integrity test, used only by the isolated test harness | Real bytes and upstream SHA-512 verification | Always blocked, even if an installation flag is set |
| Signed, reserved for an approved future release configuration | Upstream validation plus a mandatory fail-closed publisher verifier | Requires an explicit enablement, confirmation, re-verification and an inactive device session |

`autoDownload`, `autoInstallOnAppQuit`, prereleases and downgrades are disabled. Web installers are disabled. Neither close nor ordinary application exit installs a downloaded update. The service checks active device communication both before verification and immediately before `quitAndInstall`; connecting, connected and disconnecting sessions prevent installation.

The inspected dependency is `electron-updater` **6.8.12**, alongside electron-builder **26.18.0**. Consult the [v26 documentation](https://www.electron.build/v26/docs/features/auto-update/), not unreleased v27 behavior. In this installed updater, NSIS verification can be skipped when publisher metadata is absent, and its PowerShell verifier has compatibility fallbacks when verification tooling is unavailable. Source inspection confirmed these behaviors remain unchanged after the 6.8.11 → 6.8.12 patch update. PortScope does not override those checks to return success: production downloads/installations remain gated, and a future signed policy must additionally fail closed when publisher authenticity cannot be established. The test harness's unsigned NSIS rejection test supplies publisher metadata and uses the upstream verifier unchanged.

SHA-256 manifests and updater SHA-512 digests establish byte integrity relative to their metadata. They do **not** independently establish publisher authenticity. No keys, certificates or access tokens are embedded in the renderer or committed to the repository.

### Production dependency remediation

The two reported moderate production findings represented one underlying issue: vulnerable `semver` range parsing, propagated through `electron-updater`. Updating the updater to 6.8.12 alone did not fix it because that version still requests `semver ~7.7.3`. The project therefore overrides only vulnerable major-7 versions with 7.8.6, preserving consumers of major 5 and 6. The updater's stale nested lock entry was corrected to the existing registry URL and verified integrity record for 7.8.6; the lockfile was preserved. A clean `npm ci` completed successfully and `npm audit --omit=dev` reported no production findings. See [PHASE_7_REPORT.md](./PHASE_7_REPORT.md) for executed regression/packaging commands and remaining development advisories; a version edit alone is not verification.

## Distribution support and manual updates

| Distribution | Upstream capability | PortScope behavior now |
| --- | --- | --- |
| Windows NSIS | Supported by `NsisUpdater` | Real checks; production downloads/installations gated. Close PortScope and run a trusted newer installer in the same scope/location. |
| Windows portable | No NSIS self-update contract | Manual replacement of the closed portable executable; preserve user data. |
| macOS DMG + ZIP, x64/arm64 | Signed application required; ZIP is required for update delivery | Separate architecture feeds and real checks; gated installation. Quit the app and replace its application bundle using a trusted matching-architecture distribution. |
| Linux AppImage | Supported while running as an AppImage | Real checks when `APPIMAGE` is available; gated installation. Quit, replace the matching AppImage and restore its executable permission if needed. |
| Ubuntu DEB | electron-updater includes a DEB updater | PortScope deliberately uses manual package-manager upgrades; obtain a trusted DEB and use the normal system package tools. |
| Unpacked/unknown builds | Not an installed distribution | Manual guidance; no guessed updater format. |

Obtain distributions from the [official repository](https://github.com/3ayomidepeter/portscope). Verify publisher signatures when signed releases become available; local preview checksums alone do not turn an unsigned preview into a trusted production release. User preferences are stored in Electron's user-data directory, separately from program files. The update-check preference is written atomically and defaults off. It permits a check on startup, never automatic downloading or installation.

## Release metadata and publication prerequisites

[Packaging configuration](./electron-builder.yml) prepares GitHub update metadata without uploading it. [Packaging scripts](./scripts/package.cjs) run with publishing disabled. Current-build artifacts, their supported blockmaps and validated update YAML are included in checksums and staged together. Metadata must reference existing generated files with matching sizes/digests; missing or stale supporting artifacts fail packaging/staging.

Windows uses `latest.yml`; Linux uses `latest-linux.yml`. Independent macOS jobs use `latest-x64-mac.yml` and `latest-arm64-mac.yml`, avoiding a shared `latest-mac.yml` collision. The architecture-specific channel choice must remain consistent between packaged configuration, runtime provider and release assets. Preserve the NSIS installer and its blockmap; preserve the macOS ZIP, DMG and generated blockmaps; preserve supported Linux distributions and metadata. Portable executables are distributed manually.

Before enabling installation, establish protected release ownership, reviewed immutable assets, Windows Authenticode publisher identity, signed/notarized macOS builds, and an explicit Linux publisher-authenticity policy. Protect signing credentials in a CI secret store, timestamp signatures where supported, verify them on clean systems, and test signed upgrades on each supported architecture. A release process must upload all referenced assets and YAML together. Current preview workflows only upload workflow artifacts; they do not publish GitHub releases, create tags or enable updates automatically.

## Testing

Run `npm run dev`, open Settings and use the clearly labelled simulation scenarios: no update, new version, network failure, interrupted download and verification failure. Simulated download progress, cancellation and restart confirmation never retrieve or execute binaries. Browser preview has no updater. Production packages have no update simulation controls.

`npm test` covers real semantic comparison, service transitions, consent boundaries, cancellation, concurrent operations, stale results, preferences, metadata validation, signature gates, listener cleanup, IPC validation and provider selection. `npm run smoke` exercises the development interface through Electron and preload. [END_TO_END_TESTING.md](./END_TO_END_TESTING.md) describes isolated 0.1.0/0.1.1 artifacts and a localhost release environment for actual metadata, byte download and failure testing.

The non-installable integrity harness and mocked signature-policy tests are not signed installation tests. A successful signed in-place upgrade, cross-platform native installation behavior, and a public production release feed require external prerequisites. Consult [PHASE_7_REPORT.md](./PHASE_7_REPORT.md) and the generated integration report for actual execution evidence; configuring a test does not imply that it passed.

## Signed-upgrade readiness

[SIGNING.md](./SIGNING.md) records the Authenticode publisher/timestamp requirements, macOS Developer ID/notarization requirements and Linux authenticity gap. Separate production candidate commands enforce signing preflight and strict artifact validation; existing unsigned previews and disabled production installation policy remain unchanged. Generating a valid signed candidate is one gate, not evidence that an installed upgrade succeeds.

The isolated Windows signing lab extends the real 0.1.0/0.1.1 environment with a dedicated application identity and a test-only localhost provider. Any temporary test credential and trust must stay inside an approved disposable guest. The normal NSIS verifier is retained; no renderer input redirects production updates. [RELEASE_READINESS.md](./RELEASE_READINESS.md) records whether installation, preference-preserving upgrade, negative cases and uninstallation actually ran. Until that evidence and production trust prerequisites exist, do not present signed installation as verified.
