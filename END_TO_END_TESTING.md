# Local application update integration testing

This environment tests application updates, not firmware updates. It uses two real, isolated Windows NSIS builds and the installed `electron-updater` implementation. It does not install an unsigned executable, modify a user's installed PortScope, or alter the production update feed.

## Prerequisites and commands

Use a Windows x64 development machine with Node/npm, the project dependencies installed with `npm ci`, and the normal Electron/electron-builder prerequisites in [PACKAGING.md](./PACKAGING.md). Close project applications before restoring dependencies. Run resource-intensive commands sequentially and wait for each exit code.

```powershell
npm.cmd ci
npm.cmd test
npm.cmd run typecheck
npm.cmd run build
node scripts/update-e2e-build.cjs
node scripts/update-e2e.cjs
```

The build command creates a new directory under `release/update-e2e/run-*`. It calls electron-builder sequentially for versions **0.1.0** and **0.1.1**, using `extraMetadata.version` and separate output directories. It never rewrites the working project's version. Hashes of the source package manifest and lockfile are compared before and after building. Signing credentials are excluded from these local unsigned builds, as with ordinary preview packaging. These test artifacts must not be published as production updates.

Only isolated fixtures request electron-builder's supported `compression: store` setting. In the installed builder, this disables compression of the outer NSIS wrapper (`SetCompress off`); it does **not** disable compression of the inner application payload for the default differential-aware NSIS target. That path resets its archive options to `compression: normal`, a 1 MB dictionary and non-solid compression, producing 7-Zip arguments including `-mx=9 -md=1m`. Fixture generation can therefore still spend substantial time compressing the application; no build-time improvement is claimed. Observed fixture generation took approximately 20 minutes on this Windows environment. The observed 0.1.0 fixture installer was 126,123,265 bytes, compared with the earlier normal preview's 125,125,350 bytes.

The fixtures retain genuine NSIS payloads, generated metadata, blockmaps and integrity checks. Normal preview packaging keeps its existing settings. The fixture process clears inherited `ELECTRON_BUILDER_COMPRESSION_LEVEL` overrides to reduce configuration variability, and its manifest records the requested compression setting. None of this changes signing or installation restrictions; actual installer execution remains unverified until separately performed.

Each version directory contains a real `win-unpacked/PortScope.exe`, an NSIS setup executable, its blockmap, generated `latest.yml`, and a checksum manifest. A `manifest.json` records versions, paths, sizes, SHA-256 values and source manifest/lockfile hashes. `release/update-e2e/latest-run.json` points at the most recent completed pair. An interrupted build does not become the latest completed fixture. To retest a specific pair:

```powershell
node scripts/update-e2e.cjs "C:\absolute\path\to\release\update-e2e\run-EXAMPLE\manifest.json"
```

Only manifests inside the project's isolated fixture directory are accepted. The isolated packages carry an intentionally unreachable loopback placeholder feed; the harness supplies its own ephemeral loopback server to an injected updater. No renderer API can change a feed URL.

Launch and verify each generated application independently of the development server, sequentially:

```powershell
node scripts/packaged-smoke.cjs --executable "C:\absolute\path\to\run-EXAMPLE\0.1.0\win-unpacked\PortScope.exe" --version 0.1.0
node scripts/packaged-smoke.cjs --executable "C:\absolute\path\to\run-EXAMPLE\0.1.1\win-unpacked\PortScope.exe" --version 0.1.1
```

The override accepts only real `PortScope.exe` files under this project's release directory. Each smoke run verifies the reported version, production update restrictions and absent update-simulation controls, existing simulator/discovery behavior, theme/sidebar and automatic-update-check preference persistence across two launches, and clean shutdown. It uses an isolated profile and deliberately invalid development-server URL. These launches verify the generated applications; they do not install either application or replace an installed version.

The [packaged smoke driver](./scripts/packaged-smoke.cjs) waits for actual React controls and the typed preload bridge before evaluating the walkthrough. Three named first-launch evaluations cover simulator/discovery, production update IPC/controls and preference changes; two restart evaluations check theme/sidebar and the automatic-update-check preference. Every CDP request keeps its 30-second limit and every UI-condition wait keeps its 15-second limit. The total walkthrough may exceed 30 seconds because independent stages now have separate request deadlines. No functional checks are skipped. [The CDP helper](./scripts/packaged-smoke-cdp.cjs) rejects socket-close/error conditions promptly and cleans up listeners/timers; destroying the closing window can end its CDP connection before a reply, but the application process must still exit cleanly with code 0.

Current execution evidence belongs in [RELEASE_READINESS.md](./RELEASE_READINESS.md). Portable smoke passed both launches and preference/shutdown checks. Earlier unpacked attempts failed at shutdown, restart CDP loading or the former aggregate walkthrough deadline. The latest phased unpacked run also **failed**: all three initial functional stages passed, but after `window.close()` the CDP connection closed with code 1006 and the main process remained alive through the 30-second exit wait. Harness cleanup terminated it; restart checks never ran. The underlying shutdown cause is unconfirmed, and portable success does not establish an unpacked smoke pass. All four [CDP helper tests](./packaged-smoke-cdp.test.cjs) passed separately and in the completed expanded full suite: **131 passes (62 Node + 69 Vitest)**, four Linux-only skips and all 12 Vitest files executed. A passing functional evaluation or full unit suite alone is not a passing smoke run.

## What the integration actually exercises

[The launcher](./scripts/update-e2e.cjs) compiles the **actual** [production update service](./src/main/services/production-updates.ts) into the isolated harness directory, then runs [the integration harness](./scripts/update-e2e-run.cjs) in real Electron. It reads versions from both generated ASAR application bundles. The version adapter uses the generated 0.1.0 package version, and the release server serves generated 0.1.1 metadata and its real installer.

[The release server](./scripts/local-release-server.cjs) listens only on `127.0.0.1` with an automatically assigned port. It serves an allowlist of generated metadata and referenced regular artifact files. It rejects unrelated files, traversal, non-GET requests and replacement symlinks. Its scenario routes deliberately provide missing/malformed/equal/older metadata, corrupted bytes, an interrupted body, and a throttled body. These conditions modify responses, never the generated artifacts on disk. Connections and streaming timers are closed after each run.

The harness verifies:

- Real metadata retrieval, newer-version detection and no automatic download after checking.
- Equal-version and downgrade rejection using electron-updater's semantic version comparison.
- Missing and malformed metadata errors and recovery using the same production service instance.
- Explicit downloading of the real installer, intermediate progress, expected length and SHA-512 integrity.
- A real sandboxed Electron window running the built React Settings UI, production preload and actual production IPC handlers. It clicks Check/Download, verifies visible intermediate progress and completion, and rejects simulation inputs, arbitrary feed input, invalid preferences, installation, and a second window's unauthorized request. Hardware discovery is explicitly unavailable in this isolated update test; no native hardware calls or fabricated ports are used.
- Concurrent check/download rejection, cancellation of a real transfer, and pending-cache cleanup.
- A broken HTTP transfer followed by an explicit successful check and download.
- Corrupted artifact rejection by electron-updater's SHA-512 verifier.
- Listener cleanup and prevention of late state changes after disposing an active transfer.
- The original 0.1.0 artifact remains unchanged after all tests.

There are **two distinct verification paths**. For successful network/integrity cases, a non-installable subclass of upstream `AppUpdater` uses its real `executeDownload` and `ElectronHttpExecutor`. Its `quitAndInstall` always throws, and the production service's explicit test policy never enables installation. This tests byte integrity; it is not publisher authentication.

Separately, the **unmodified `NsisUpdater`** downloads the same real unsigned installer with `publisherName: Ayomide Olowooje Peter` in its isolated configuration. The test requires `ERR_UPDATER_INVALID_SIGNATURE`. It does not replace the signature verifier, fabricate a certificate or disable verification. Successful unsigned downloading in the integrity-only path does not imply acceptance by the production signature path.

The result file is printed as `UPDATE_E2E_RESULTS=.../runtime-*/results.json`. It records cases, pass/fail, runtime versions, requests and whether installation was attempted (always false). A failing assertion exits nonzero. Starting the harness or beginning a build is not success. Actual execution results belong in the implementation handover; these instructions alone are not evidence that a run passed.

## Inspecting the localhost release server manually

After generating a fixture:

```powershell
node scripts/local-release-server.cjs "C:\absolute\path\to\run-EXAMPLE\0.1.1"
```

The printed `/good/` URL serves `latest.yml` and its referenced artifacts. Other routes are `/equal/`, `/older/`, `/missing/`, `/malformed/`, `/corrupt/`, `/interrupted/` and `/slow/`. Press Ctrl+C to stop it. These routes exist only in the development server module, excluded from production packages. Never use this HTTP localhost server as a production release feed.

Inspect generated hashes with:

```powershell
Get-FileHash "C:\absolute\path\to\PortScope-0.1.1-win-x64-setup.exe" -Algorithm SHA256
Get-AuthenticodeSignature "C:\absolute\path\to\PortScope-0.1.1-win-x64-setup.exe"
```

Local previews are expected to report an unsigned signature status. SHA-256 and SHA-512 detect byte changes relative to trusted metadata; neither proves who published an artifact.

## Actual installation procedure and external prerequisites

Full installed-application 0.1.0 → 0.1.1 replacement is a separate acceptance test. It requires a Windows signing identity with a verified publisher, securely signed artifacts, a reviewed trusted release feed, and a production installation policy enabled through reviewed main-process code. The integration adapter does not replace those prerequisites.

On a disposable Windows machine, install signed 0.1.0, record its version/theme/sidebar preferences, and connect the virtual device. Publish signed 0.1.1 artifacts only to an authorized test feed after explicit release authorization. Check for an update, confirm the download and verify progress. Confirm that restarting is unavailable during a communication session. Disconnect, explicitly confirm restart, then verify installed version 0.1.1, retained preferences, working PING/VERSION, and operation without a development server. Test a missing feed, truncated artifact and invalid signer first: installed 0.1.0 must remain operational.

This repository does not automatically perform that publication or installation. Do not redirect the production renderer to a test server or weaken fixed-source/signature restrictions. macOS installation additionally needs Developer ID signing, hardened runtime and notarization; Linux installation needs separate distribution-specific verification. See [UPDATES.md](./UPDATES.md) for supported and manual-only formats.

## Failure recovery and scope

A failed/cancelled download is never automatically retried or installed. Check for updates again and explicitly request a new download. Each case uses fresh user-data/cache directories. The harness closes its server and exits Electron on completion. Failed fixture directories remain available for diagnosis. A new build creates a new directory rather than overwriting the working application or an earlier fixture.

The installed upstream updater exposes no public cancellation method for an in-flight metadata check. Disposing the PortScope service ignores a late check result; it does not promise immediate cancellation of the upstream request. Download cancellation is separately tested. This metadata-check limitation does not establish the cause of the unresolved fresh-first-launch unpacked shutdown failure: saving the automatic-check preference alone does not start a check.

The UI case opens a visible 1200×800 Settings window, matching the application's foreground startup. Only after that page loads does it create the second window for the unauthorized-sender check; that window is destroyed immediately after its request is rejected. This avoids starting two hidden renderer processes simultaneously and keeps the real Settings window active for the download walkthrough.

For UI startup failures, inspect the printed `UPDATE_E2E_UI_DIAGNOSTICS` file and `uiLoadDiagnostics` in the results. The harness verifies that each HTML entry is a regular file, converts its canonical path with `pathToFileURL`, and retains bounded navigation, preload, renderer and child-process events. Diagnostic snapshots include window visibility, renderer PID and Electron process metrics to distinguish process startup from document loading. Page loading now has an explicit 20-second limit, chosen to match the existing UI condition-wait budget; previously the page-load operation itself had no explicit timeout. A failed navigation stops without retrying. An `ERR_FAILED` message alone does not establish whether the cause was path handling, renderer failure or the environment; use the captured evidence before claiming a root cause. This diagnostic wrapper does not change file origins, CSP, sandboxing or production settings.

Unit tests and Electron UI smoke tests cover additional IPC validation, fixed production-provider selection, mock-provider exclusion from packaged builds, preferences, active-session prevention and the labelled development simulator. These complement the localhost artifact integration, which also includes actual main/preload/renderer IPC. The integration harness reads both generated application bundles; it does not launch each fixture's graphical executable. The separate packaged smoke check can launch generated fixture executables independently. Complete installed-application replacement, real signed-update acceptance, macOS installation and Linux installation remain external/OS-specific checks until separately executed and recorded.
