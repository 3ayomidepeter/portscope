# Phase 7B implementation and verification report

This report distinguishes implemented behavior, executed checks, simulated behavior and outstanding external prerequisites. **All independently achievable Windows implementation and verification work is complete.** A signed installed upgrade remains blocked by signing and trusted release prerequisites; it is not claimed as verified. No release, Git tag or push is part of this work.

## Development environment restoration

Project-specific process inspection preceded dependency restoration after the owner closed PortScope. Unrelated applications were not terminated. Intentional source changes and the lockfile were preserved; no forced audit fix or lockfile deletion was used. The manifest/lockfile resolution was restored with clean `npm.cmd ci` executions.

The restored baseline completed **53 automated tests**, TypeScript checking, application build and the Electron smoke walkthrough before further Phase 7B changes. Later dependency remediation was also verified through a clean `npm.cmd ci`. The final regression run passed **97 tests**: 28 Node tests and 69 Vitest tests; four Linux-only Node scenarios were skipped on Windows. This includes the added fixture-configuration regression and five macOS lifecycle regressions.

An intermittent Vitest worker-start failure was investigated separately from test failures. Installed Vitest awaits environment initialization before its fixed 60-second worker-start acknowledgement. Lightweight diagnostics measured worker creation at about 197 ms, Vitest imports at about 857 ms, and cold jsdom initialization imports at 10.6–25.1 seconds. All these diagnostics exited 0. [Vitest configuration](./vitest.config.ts) now defaults main/shared tests to Node; only the two React test suites opt into jsdom. No tests were removed, timeouts increased, or security settings changed. An earlier rerun completed 64 tests in 11 Vitest files; the final expanded rerun completed **69 tests in all 12 Vitest files in 29.36 seconds**. Renderer tests still require jsdom; these observed successful runs do not guarantee against every future host startup delay.

## Requirement coverage

| Requirement | Implementation and evidence | Verification status |
| --- | --- | --- |
| Real main-process update provider | [ProductionUpdates](./src/main/services/production-updates.ts) wraps the installed electron-updater. [Factory](./src/main/services/update-provider-factory.ts) selects NSIS, macOS or AppImage from packaged status and distribution metadata. | Implemented; service and factory regression tests passed. |
| Actual availability checks and release notes | Supported packaged formats use the fixed official `3ayomidepeter/portscope` GitHub repository. Metadata, available version, notes and last successful check are exposed in a bounded typed snapshot. Missing/network-failed feeds become recoverable errors. | Real localhost retrieval of generated 0.1.1 metadata for the generated 0.1.0 version passed. A published production feed remains an external prerequisite. |
| Semantic versions and downgrade prevention | Updater semver comparison rejects equal versions, older versions and prereleases. Metadata version/files/digests are validated before a download can be offered. | Unit tests and real-feed equal/older-version rejection passed. |
| Explicit downloads, progress and cancellation | Automatic downloading is off. User actions request downloads; progress comes from upstream events. Cancellation retains the operation lock until cleanup completes and ignores late completion. Failed or interrupted transfers require another explicit action. | Unit/component tests plus real-byte download/progress, HTTP cancellation/cache cleanup and interrupted-transfer recovery integration passed. |
| Verification and failure recovery | Upstream SHA-512 validation rejects corrupted bytes. Malformed metadata, unsafe artifact references and stale results are rejected. No error path installs an executable. | Unit/staging tests and real missing/malformed metadata recovery, corrupted-download rejection and unmodified NSIS unsigned-signature rejection passed. |
| Restart confirmation and device protection | Main owns the native confirmation dialog. Only one confirmation may be pending. Active connecting/connected/disconnecting sessions prevent installation; activity and publisher validity are checked again immediately before restart. | Unit tests and Electron development smoke passed; actual signed installation remains externally blocked. |
| Concurrent requests and cleanup | One operation runs at a time; cancellation drains the active operation. Disposal cancels work and removes owned listeners while retaining the updater's internal error handling. Late results cannot mutate a disposed service. | Unit tests and real HTTP concurrency rejection, cancellation and active-transfer disposal integration passed. |
| Narrow validated IPC | [Update IPC](./src/main/ipc/updates.ts) verifies the owning main frame and argument shapes/counts. [Preload](./src/preload/index.ts) exposes specific methods only. No renderer-controlled feed, path, executable, policy or credentials. | Unit tests, standalone packaged smoke rejection cases and built React Settings through sandboxed preload/production IPC real-download integration passed. |
| Settings and preferences | [Settings](./src/renderer/src/UpdateSettings.tsx) displays actual application version, OS/architecture, availability, notes and progress; actions follow main-provided capabilities. Startup-check preference persists atomically in user data and defaults off. Cancellation remains accessible during download. | Component tests and development smoke passed. Final standalone and portable smoke verified theme/sidebar and automatic-update-check preferences across launches, including the persisted preference file. |
| Development mock exclusion | Only unpackaged applications select the clearly labelled development update simulator. Packaged applications have no update scenario controls. The independent virtual device simulator remains available in production. | Factory/component tests plus standalone unpacked, portable, isolated 0.1.0 and isolated 0.1.1 smoke passed. |
| Platform behavior | NSIS, macOS and AppImage use supported providers; portable, DEB and unpacked/unknown distributions receive manual-update guidance. macOS uses architecture-specific channels. | Configuration and selection tests passed. Current macOS/Linux builds have not run locally. |
| macOS application lifecycle | [ApplicationUpdates](./src/main/services/application-updates.ts) owns one native controller across window closure/reopening, retains operation locks while cancellation drains and tracks active/closing device sessions. App quit disposes the underlying controller. | Five lifecycle regressions passed: reuse/listener cleanup, stale closed-window results, cancellation locks, active-session tracking and application shutdown. Native macOS execution remains unverified. |
| Real update metadata generation | [Builder configuration](./electron-builder.yml) prepares fixed GitHub metadata with publishing disabled. [Build wrapper](./scripts/build-with-artifacts.cjs) captures artifact events through finalization, including YAML emitted after builder snapshots its return value. | Regression fixtures passed. Final Windows packaging generated `latest.yml`, a matching 125,125,866-byte installer reference and its blockmap; staging validation passed. |
| Artifact staging and collisions | [Metadata validation](./scripts/update-artifacts.cjs), [checksums](./scripts/checksums.cjs) and [staging](./scripts/stage-artifacts.cjs) require current-build distributions, valid references, SHA-512/size matches and required blockmaps. Stale files are excluded. macOS channels cannot overwrite the other architecture. | Representative Windows/macOS/Linux regression tests passed. Final combined Windows files passed validation and were staged in `release/upload-Dtvnqp`. Current macOS/Linux execution remains unverified. |
| Localhost release server | [Release server](./scripts/local-release-server.cjs) binds only to loopback and serves allowlisted fixture artifacts. It supports real metadata, slow transfers, corrupt bytes, interrupted responses and missing/malformed feeds. | Node tests and all 12 generated-artifact integration cases passed; results include the actual HTTP request log. |
| Isolated 0.1.0 and 0.1.1 builds | [Fixture builder](./scripts/update-e2e-build.cjs) uses `extraMetadata.version` and unique output directories. It verifies source manifest/lockfile hashes and records paths, sizes and hashes. It never rewrites the working version or publishes. | Both genuine unsigned NSIS builds completed under `release/update-e2e/run-wpS4IT`. Source manifest/lockfile and original version were preserved. Both separate executable smoke runs passed. |
| Real artifact integration | [Launcher](./scripts/update-e2e.cjs) and [Electron harness](./scripts/update-e2e-run.cjs) exercise actual generated metadata/downloads through the real service and upstream updater networking/integrity logic. | All 12 cases passed in Electron 45.8.1 with updater 6.8.12. Real byte transfer/integrity and UI-to-main integration are verified; installation was not attempted and the positive integrity adapter cannot install. |
| Windows packaging regression | Existing unpacked, assisted NSIS and portable targets remain. [Packaged smoke](./scripts/packaged-smoke.cjs) tests startup/preload/device simulator, read-only discovery, update policy, actual version and preference persistence without a development server. | `pack:win`, `dist:win`, `dist:portable`, standalone unpacked smoke and portable smoke completed successfully. Both smoke variants verified persistence and shutdown. |
| Dependency review | Compatible updater patch and narrowly scoped semver override remove the production findings. Build-tool advisories are documented below. | Clean restoration completed; production audit reports zero findings. |
| Documentation and security boundaries | [UPDATES.md](./UPDATES.md), [END_TO_END_TESTING.md](./END_TO_END_TESTING.md), [ARCHITECTURE.md](./ARCHITECTURE.md), [PACKAGING.md](./PACKAGING.md), [CI_CD.md](./CI_CD.md) and [README.md](./README.md) explain the actual pipeline, testing and restrictions. | Updated. No publishing, signing credentials, generic IPC, sandbox bypass or physical communication added. |

## Production policy versus integration tests

Current packaged previews allow real checks only for supported formats. **Production downloads and installation remain disabled** until trusted release ownership, publisher verification and signing prerequisites are approved. Renderer input, preferences and environment variables cannot enable installation or redirect the production source.

The development provider simulates progress/failures/restart confirmation without downloading or installing application files. This simulation is separate from the generated-artifact integration harness.

The integration harness uses real 0.1.0/0.1.1 artifacts, metadata, HTTP transfers and upstream digest validation through an explicitly non-installable test policy. A separate unmodified NSIS updater is configured with publisher information to verify that an unsigned fixture is rejected. A successful integrity transfer is not a successful publisher signature or installed upgrade. Neither harness path calls a real installer.

Windows Authenticode signing, a matching trusted publisher identity, protected immutable release assets and a reviewed release pipeline remain prerequisites for a real installed Windows upgrade. macOS additionally requires Developer ID signing, appropriate hardened-runtime entitlements, notarization and platform testing. AppImage installation needs an explicit reviewed publisher-authenticity policy; SHA-256/SHA-512 alone do not establish it.

## Dependencies and audit findings

The existing real-update dependency was updated compatibly to `electron-updater` **6.8.12**. Its semver dependency still requested a vulnerable major-7 range, so the manifest overrides only `semver@>=7.0.0 <7.8.6` with **7.8.6**, preserving major-5/6 consumers. The corresponding stale nested lock entry was repaired using the existing registry integrity record and verified by clean `npm.cmd ci`. No forced major upgrade or builder downgrade was used.

The interrupted audit work left a partially restored dependency tree. The initial full audit recorded **14 findings: 13 moderate, 1 high**. After compatible remediation and clean installation, the final full audit reports **12 development findings: 11 moderate, 1 high**. The final production-only audit reports **0 findings**. npm reports affected packages in dependency chains, so these totals do not represent 12 unrelated root vulnerabilities.

| Remaining development packages | Severity and impact | Remediation decision |
| --- | --- | --- |
| `tar` | High. Archive extraction/parser/containment and resource-exhaustion findings can affect build infrastructure processing malicious archives. | The available patched line requires a major upgrade beyond the current build-tool dependency contract. Do not force it into packaging without upstream compatibility verification. |
| `glob`, `minimatch` | Moderate. Pattern matching/ignore handling and resource exhaustion can affect build inputs. | Current-major patch checks did not provide a complete compatible resolution. New major APIs require upstream migration and platform packaging regression. |
| `@electron/asar`, `@electron/universal`, `app-builder-lib`, `dmg-builder`, `electron-builder`, `electron-builder-squirrel-windows`, `electron-winstaller`, `rimraf`, `temp` | Moderate propagated dependency findings in development/build tooling. | npm's proposed builder downgrade is not a safe automatic remediation for the working cross-platform configuration. Keep isolated runners, trusted build inputs and minimum credentials while tracking compatible upstream fixes. |

Full audit evidence is stored locally in [audit-final.json](./release/verification/audit-final.json) and the final zero-finding production result in [audit-production-final.json](./release/verification/audit-production-final.json). The older `audit-production-after.json` predates the completed remediation and is not the final result. These ignored verification outputs are local evidence, not committed release assets. A zero production audit does not certify Electron, operating-system components or the release pipeline.

## Verification ledger

Resource-intensive operations were run sequentially. The following results are from completed executions, including the final rebuilt standalone and portable applications.

| Command / check | Observed result | Exit code |
| --- | --- | --- |
| Initial restoration `npm.cmd ci` | Completed; baseline environment restored with manifest/lockfile preserved. | 0 |
| Restoration baseline `npm.cmd test` | 53 tests passed before continuation changes. | 0 |
| Restoration baseline `npm.cmd run typecheck` | Passed. | 0 |
| Restoration baseline `npm.cmd run build` | Passed. | 0 |
| Restoration baseline `npm.cmd run smoke` | Completed Electron walkthrough. | 0 |
| Final dependency restoration `npm.cmd ci` | Clean reproducible installation with updater/semver remediation. | 0 |
| `npm.cmd audit --json` | 12 development findings: 11 moderate, 1 high. Nonzero exit reports the remaining advisories. | 1 |
| `npm.cmd audit --omit=dev` | 0 production findings. | 0 |
| Completed `npm.cmd test` before final regressions | 91 passed: 27 Node and 64 Vitest tests. Four Linux-only scenarios skipped on Windows. All 11 Vitest files executed; Vitest duration 68.88 seconds after the environment split. | 0 |
| Completed `npm.cmd run typecheck` before final lifecycle change | Completed successfully. | 0 |
| Completed `npm.cmd run build` before final lifecycle change | Completed successfully. | 0 |
| Completed `npm.cmd run smoke` before final lifecycle change | Completed: simulator communication/recovery, read-only discovery (one port), development update confirmation, active-session guard, cancellation and error recovery. | 0 |
| Final `npm.cmd test` | 97 passed: 28 Node and 69 Vitest tests; four Linux-only scenarios skipped on Windows. All 12 Vitest files executed in 29.36 seconds, including the fixture merge and macOS lifecycle regressions. | 0 |
| Final `npm.cmd run typecheck` | Completed successfully. | 0 |
| Final `npm.cmd run build` | Completed successfully; main bundle transformed 14 modules and emitted 44.40 kB. | 0 |
| Final `npm.cmd run smoke` | Completed full simulator/update walkthrough, active-session guard, native simulated-restart confirmation, cancellation/recovery and read-only discovery of one port. | 0 |
| `npm.cmd run pack:win` | Completed; generated the unsigned Windows x64 unpacked executable. | 0 |
| Initial `npm.cmd run dist:win` | Completed; generated unsigned NSIS installer, matching update YAML and blockmap. Initial installer size: 125,125,350 bytes; superseded by the final combined build below. | 0 |
| Initial NSIS manifest/metadata staging validation | Completed; initial installer, YAML, blockmap and checksum manifest copied to `release/upload-3vTF15`. Historical evidence: [nsis-staging.json](./release/verification/nsis-staging.json). | 0 |
| Initial `npm.cmd run dist:portable` | Completed; generated the unsigned portable executable (112,915,490 bytes) and SHA-256 manifest; superseded by the final combined build below. | 0 |
| `npm.cmd run smoke:packaged` | Completed against the actual standalone application without a development server: PING/VERSION and simulator recovery, one discovered port, production update restrictions, invalid IPC rejection, theme/sidebar persistence and shutdown. | 0 |
| `npm.cmd run smoke:packaged -- --portable` | Completed against the generated portable executable, including simulator behavior, production update restrictions, theme/sidebar persistence across launches and shutdown. | 0 |
| `npm.cmd run test:updates:build` | Completed both isolated versions; [manifest.json](./release/update-e2e/run-wpS4IT/manifest.json) records artifacts, sizes, SHA-256 and unchanged source manifest/lockfile hashes. | 0 |
| `npm.cmd run test:updates:integration` | All 12 real metadata/download/integrity/IPC/signature-rejection cases passed; [results.json](./release/update-e2e/run-wpS4IT/runtime-GBg5iR/results.json) records Electron/updater versions, requests and `installationAttempted: false`. | 0 |
| `node scripts/packaged-smoke.cjs --executable "C:/Users/USER/Downloads/PortScope/release/update-e2e/run-wpS4IT/0.1.0/win-unpacked/PortScope.exe" --version 0.1.0` | Completed: actual 0.1.0 version, simulator recovery, production restrictions/IPC rejection, one read-only discovered port, theme/sidebar persistence and shutdown. | 0 |
| `node scripts/packaged-smoke.cjs --executable "C:/Users/USER/Downloads/PortScope/release/update-e2e/run-wpS4IT/0.1.1/win-unpacked/PortScope.exe" --version 0.1.1` | Completed: actual 0.1.1 version and the same simulator, production, discovery, persistence and shutdown checks. | 0 |
| Final current-source `npm.cmd run dist:windows` | Completed; regenerated current-source NSIS installer (125,125,866 bytes), portable executable (112,919,391 bytes), update metadata, blockmap and combined SHA-256 manifest. | 0 |
| Final metadata/checksum staging and source provenance validation | Completed; current artifacts staged in `release/upload-Dtvnqp`. Packaged main exactly matches the built main bundle; packaged version is 0.1.0, updater is 6.8.12 and distribution marker is `nsis`. Evidence: [final-artifacts.json](./release/verification/final-artifacts.json). | 0 |
| Final enhanced `npm.cmd run smoke:packaged` | Completed against the regenerated standalone application: simulator/recovery, one read-only discovered port, production update restrictions, invalid IPC rejection, theme/sidebar/automatic-update-preference persistence across restart and shutdown. | 0 |
| Final enhanced `npm.cmd run smoke:packaged -- --portable` | Completed against the regenerated portable executable with the same checks, including automatic-update-preference disk persistence and restart. | 0 |
| `Get-AuthenticodeSignature` on final installer, portable and unpacked executable | All three returned `NotSigned`. Evidence: [signatures-final.json](./release/verification/signatures-final.json). Checksums are integrity evidence, not publisher signatures. | 0 |
| Final scoped process and manifest verification | No matching project Electron, PortScope, Node or packaging processes remained. Source package and lockfile hashes still match the isolated-build manifest. The read-only process query required elevation after sandbox access was denied; no process was terminated. | 0 |
| `git -c safe.directory=C:/Users/USER/Downloads/PortScope diff --check` | Passed; no whitespace errors. Git emitted only existing Windows LF-to-CRLF normalization warnings. | 0 |

## Generated artifacts and integration evidence

The following current preview artifacts were regenerated together from the final application source and validated after packaging completed. [Final artifact evidence](./release/verification/final-artifacts.json) records their paths, sizes, hashes and packaged-source provenance. The combined [SHA256SUMS.txt](./release/SHA256SUMS.txt) covers both distributions and supporting update files. Earlier [SHA256SUMS-nsis.txt](./release/verification/SHA256SUMS-nsis.txt) and [SHA256SUMS-portable.txt](./release/verification/SHA256SUMS-portable.txt) are historical evidence from separate earlier builds; they do not describe the regenerated files and must not be used to verify them.

| Artifact | Path relative to project | Size (bytes) | SHA-256 |
| --- | --- | --- | --- |
| Unpacked executable | `release/win-unpacked/PortScope.exe` | 250901504 | `bf6d42235a7e1f9633f6b60fbd1c32bb872ce48e37161543a7b3579eb74c94bf` |
| Packaged application archive | `release/win-unpacked/resources/app.asar` | 36813310 | `1b2ae45d1ba9ec676a1f72ac2d5d9ef78307c7a9b56c4fc32388eeef0f473a38` |
| NSIS installer | `release/PortScope-0.1.0-win-x64-setup.exe` | 125125866 | `426b4f9de8a46e81a971f63029aa9853eebf0d0dec361a0a453a59f3d926bf7d` |
| Portable executable | `release/PortScope-0.1.0-win-x64-portable.exe` | 112919391 | `6044c6c153c24353b66f71353e1710b71d2f0a712c78ea196d779d4d985f2716` |
| Combined Windows checksum manifest | `release/SHA256SUMS.txt` | 389 | `7ea93a37ef9a8e4b08da16406a98c294471e1ee771006fbed913e592a97ed1e0` |
| NSIS update metadata | `release/latest.yml` | 363 | `69c68902893c3f7d5fbba824ac88dfe1c2996091ea353ba2f97f41aca2789038` |
| NSIS blockmap | `release/PortScope-0.1.0-win-x64-setup.exe.blockmap` | 133240 | `6b48abfef3b6403d4e656d25d5f227619037bcdfaa314bcbdac81da389042b62` |
| Isolated 0.1.0 NSIS installer | `release/update-e2e/run-wpS4IT/0.1.0/PortScope-0.1.0-win-x64-setup.exe` | 126123265 | `6241d1b8ba27827776ddf76ce27e0b7693cb26f8f87fbfae15a0ebe00bd6af76` |
| Isolated 0.1.1 NSIS installer | `release/update-e2e/run-wpS4IT/0.1.1/PortScope-0.1.1-win-x64-setup.exe` | 126123233 | `4af808c7cf15d68124ad3788ec30123cddca0df2c17d4821ab14a982d282aa7a` |
| Isolated fixture manifest | `release/update-e2e/run-wpS4IT/manifest.json` | 1740 | `d9871bce92842e5e7bd77b5953ae48c55ef46e5fd538eff3cf5aa58b4b3f8e5e` |
| Integration results | `release/update-e2e/run-wpS4IT/runtime-GBg5iR/results.json` | 4660 | `a49f8e36c57a15f40119f712f2d92308e3a78637c5f51835b124c110e25e8fbd` |

The project root for these exact paths is `C:/Users/USER/Downloads/PortScope`. The isolated application executables are `release/update-e2e/run-wpS4IT/0.1.0/win-unpacked/PortScope.exe` and `release/update-e2e/run-wpS4IT/0.1.1/win-unpacked/PortScope.exe`; both separate launch tests completed successfully without a development server. Each version directory also contains generated `latest.yml`, the installer blockmap and `SHA256SUMS.txt`. The successful integration read the generated bundles' actual versions and left the original 0.1.0 artifact unchanged.

The initial isolated build exposed an electron-builder configuration merge failure: overriding the root GitHub `publish` object with another plain object retained incompatible GitHub keys. The fixture now overrides `publish` with a one-element generic-provider array, which replaces the original object. The loopback placeholder remains confined to isolated builds. The regression exercising the installed builder's actual configuration merge passed in the final suite. Fixture-only `compression: store` disables outer NSIS wrapper compression, but the installed builder resets the default differential-aware inner payload to normal 7-Zip compression (`-mx=9 -md=1m`). Observed fixture generation took approximately 20 minutes. No fixture build-speed improvement is claimed; genuine payloads, metadata and integrity checks remain intact, and normal preview packaging settings are unchanged.

**Artifact provenance:** the current Windows preview artifacts above were regenerated after the final macOS lifecycle correction. Inspection confirmed their packaged main bundle exactly matches [out/main/index.js](./out/main/index.js), with application version 0.1.0, electron-updater 6.8.12 and the expected `nsis` distribution marker. The first one-off ASAR inspection used a POSIX member path that this Windows ASAR API rejected; rerunning with the platform-correct member path completed successfully. This was an inspection-script error, not an application or packaging failure. The isolated integration fixtures predate that macOS-only correction, which does not change Windows behavior; they intentionally retain the exact tested bytes and hashes. The five lifecycle regressions and final source tests/typecheck/build/smoke passed, and both separate isolated executable smoke checks passed.

The completed integration report records the following 12 passing cases:

| Case | Observed result |
| --- | --- |
| Generated 0.1.1 metadata for generated 0.1.0 | New version detected; no automatic download. |
| Equal version | Not offered for download. |
| Older version | Downgrade not offered. |
| Missing metadata | Error surfaced; same service recovered on valid metadata. |
| Malformed metadata | Error surfaced; same service recovered on valid metadata. |
| Explicit real artifact download | Intermediate progress and upstream SHA-512 verification succeeded. |
| Built React Settings, sandboxed preload and production IPC | Real check/download completed with visible progress; invalid inputs and unauthorized requests were rejected. |
| Concurrent operations and cancellation | Overlap rejected; actual HTTP aborted and partial cache cleaned. |
| Interrupted transfer | Error surfaced; explicit new check/download recovered. |
| Corrupted artifact | Upstream SHA-512 rejected the body; it was not promoted. |
| Genuine unsigned installer with unmodified NSIS updater | Publisher-signature verification rejected it; no credentials or verification bypass. |
| Disposal during active transfer | Owned listeners removed and late completion could not change state. |

This run completed at `2026-12-18T16:20:32.976Z` with `passed: true`, `sourceVersionPreserved: true` and `installationAttempted: false`. The successful download path is deliberately non-installable. No signed upgrade or installed-application replacement is claimed.

Metadata names are `latest.yml` for Windows, `latest-linux.yml` for Linux x64, and `latest-x64-mac.yml` / `latest-arm64-mac.yml` for macOS. NSIS, DMG and ZIP external blockmaps are preserved; AppImage embeds its blockmap. Separate native jobs retain all supporting files through manifest-based staging. Linux architecture aliases `amd64` and `x86_64` remain supported.

Installed-source review confirms the macOS names are consistent without a duplicate architecture suffix. Builder expands `latest-${arch}` before composing metadata names and automatically appends only `-mac` for macOS. The installed updater likewise appends only `-mac` to the explicit `latest-x64` or `latest-arm64` channel; its automatic architecture suffix applies only to Linux. This is configuration/source validation, not macOS execution evidence.

## Changed files

| Category | Files |
| --- | --- |
| Main update engine and IPC | [production-updates.ts](./src/main/services/production-updates.ts), [update-provider-factory.ts](./src/main/services/update-provider-factory.ts), [application-updates.ts](./src/main/services/application-updates.ts), [update-service.ts](./src/main/services/update-service.ts), [updates.ts](./src/main/ipc/updates.ts), [main/index.ts](./src/main/index.ts) |
| Typed bridge and contracts | [preload/index.ts](./src/preload/index.ts), [contracts/updates.ts](./src/shared/contracts/updates.ts), [contracts/index.ts](./src/shared/contracts/index.ts) |
| Settings and application UI | [UpdateSettings.tsx](./src/renderer/src/UpdateSettings.tsx), [App.tsx](./src/renderer/src/App.tsx), [workspace.css](./src/renderer/src/styles/workspace.css) |
| Dependencies and build metadata | [package.json](./package.json), [package-lock.json](./package-lock.json), [electron-builder.yml](./electron-builder.yml) |
| Packaging/integrity scripts | [build-with-artifacts.cjs](./scripts/build-with-artifacts.cjs), [update-artifacts.cjs](./scripts/update-artifacts.cjs), [package.cjs](./scripts/package.cjs), [checksums.cjs](./scripts/checksums.cjs), [stage-artifacts.cjs](./scripts/stage-artifacts.cjs), [packaged-smoke.cjs](./scripts/packaged-smoke.cjs) |
| Isolated integration environment | [local-release-server.cjs](./scripts/local-release-server.cjs), [update-e2e-build.cjs](./scripts/update-e2e-build.cjs), [update-e2e.cjs](./scripts/update-e2e.cjs), [update-e2e-run.cjs](./scripts/update-e2e-run.cjs) |
| Unit, component and smoke coverage | [production-updates.test.ts](./src/main/services/production-updates.test.ts), [application-updates.test.ts](./src/main/services/application-updates.test.ts), [update-service.test.ts](./src/main/services/update-service.test.ts), [updates.test.ts](./src/main/ipc/updates.test.ts), [UpdateSettings.test.tsx](./src/renderer/src/UpdateSettings.test.tsx), [App.test.tsx](./src/renderer/src/App.test.tsx), [packaging.test.cjs](./packaging.test.cjs), [update-release-server.test.cjs](./update-release-server.test.cjs), [smoke.cjs](./smoke.cjs), [vitest.config.ts](./vitest.config.ts) |
| Documentation | [README.md](./README.md), [ARCHITECTURE.md](./ARCHITECTURE.md), [UPDATES.md](./UPDATES.md), [END_TO_END_TESTING.md](./END_TO_END_TESTING.md), [PACKAGING.md](./PACKAGING.md), [CI_CD.md](./CI_CD.md), this report |

## Remaining limitations and manual verification

The owner reported all four previous Package previews jobs passed: Windows x64, Ubuntu x64, macOS Intel x64 and macOS Apple Silicon arm64. These are results for the previous workflow revision. Current metadata/dependency changes have not been executed in GitHub Actions, and this Windows task cannot establish current macOS/Linux build or update execution.

Actual installation, uninstallation, a signed in-place upgrade and public production-feed behavior remain unverified. No credentials were fabricated and no unsigned production update was published. The current build cannot download/install from the production UI by design. Positive localhost download verification uses the non-installable integration policy; it must never be described as a signed application upgrade.

Two nonblocking upstream warnings were observed: Node emitted `DEP0190` during the native NSIS publisher-signature test, and Vite warned about future configuration-loader behavior. The genuine unsigned-installer rejection still passed, as did the application builds. These warnings were not suppressed; upstream tooling compatibility remains a maintenance item.

Read-only serial discovery is distinct from hardware communication: the smoke test observed one enumerated port, but no physical port was opened and no device commands were sent. The simulator, both themes and existing console/session behavior remain within regression coverage.

For a manual follow-up, launch the generated standalone executable with no development server, confirm the displayed version and absence of update simulation controls, exercise SIM-01 PING/VERSION and reconnect, switch theme/collapse the sidebar, close and reopen, and confirm preferences persisted. These actions also passed the automated packaged walkthrough. For a trusted future NSIS release, perform the documented signed 0.1.0-to-0.1.1 procedure on an isolated Windows test machine before enabling production installation.
