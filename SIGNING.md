# Signing and trusted updates

PortScope remains an AI-assisted prototype. Signing readiness is not a signed release, and a development certificate is not a publicly trusted publisher identity. The existing preview commands remain unsigned. Production update downloading and installation stay disabled until publisher credentials, trusted release infrastructure and an installed upgrade have been verified. Current outcomes and outstanding gates are recorded in [RELEASE_READINESS.md](./RELEASE_READINESS.md).

## Audit scope and version boundary

This audit checked the installed Electron **45.8.1**, electron-builder **26.18.0** and electron-updater **6.8.12**, their installed implementations and the official references below. The lockfile, rather than a floating website example, determines the APIs used here. Read the v26 builder documentation: v27 examples using `win.sign`, nested `mac.sign` or signed update manifests do not describe this installation. The existing renderer sandbox, context isolation, sender validation and hardware restrictions are unchanged.

| Area | Required trust and implementation | Remaining external prerequisite |
| --- | --- | --- |
| Windows application and NSIS | Authenticode signing with an approved publisher identity; sign application, installer and uninstaller; SHA-256 signatures and a trusted timestamp; strict post-build verification | Legitimate credential/private-key access, approved certificate common name and SHA-256 leaf certificate pin, timestamp service access and a clean validation environment |
| Windows update | Generated `app-update.yml` contains the expected publisher; NSIS checks the downloaded signature; PortScope additionally checks publisher trust before enabling installation | A reviewed production update policy, protected release pipeline and an actual installed, signed upgrade |
| Windows portable | Sign the portable wrapper and packaged executable; verify both | Manual replacement remains the supported update method |
| macOS | Developer ID Application identity, same Apple Team ID across versions, hardened runtime, necessary entitlements, notarization and validated stapled ticket | Apple Developer membership, certificate/private key, notarization credentials, native x64/arm64 execution |
| Linux | SHA-512 metadata and SHA-256 manifests detect changed bytes; publisher authentication needs an independently trusted signing/repository policy | An approved Linux trust root and enforcement path; no automatic installation policy is enabled |
| Release service | Fixed official repository, protected credentials and release approvals, complete metadata/artifact sets, authenticated initial installation | A reviewed release process and published trusted feed; nothing is published by local packaging |

## Windows signing architecture

Use the separate production release entry point described in [RELEASE_READINESS.md](./RELEASE_READINESS.md). It validates signing prerequisites before building, applies `forceCodeSigning: true`, writes into an isolated output directory, sets `publish: 'never'` and validates signatures before accepting the release evidence and checksum set. Ordinary commands in [PACKAGING.md](./PACKAGING.md) remain preview builds and must not discover signing identities accidentally.

For builder 26, the signing configuration belongs under `win.signtoolOptions`; the relevant properties are `publisherName`, `certificateSha1`, `signingHashAlgorithms` and `rfc3161TimeStampServer`. `WIN_CSC_LINK`/`WIN_CSC_KEY_PASSWORD` are the Windows credential variables; builder also supports the shared `CSC_LINK`/`CSC_KEY_PASSWORD`. The project release wrapper deliberately accepts a narrower, explicit credential configuration than every upstream option. A store thumbprint chooses a certificate; it does not mean the artifact uses SHA-1. Artifact signing is configured separately as SHA-256. [Builder v26 signing options](https://www.electron.build/v26/docs/api/app-builder-lib.interface.windowssigntoolconfiguration/), [builder credential variables](https://www.electron.build/v26/docs/features/code-signing/).

The Windows release operator must supply the actual legal publisher identity from the certificate. The package author, product name and repository owner are not substitutes. Never infer a certificate subject from `Ayomide Olowooje Peter` or manufacture a certificate to satisfy production checks. The wrapper requires `PORTSCOPE_WIN_PUBLISHER` as the exact certificate common name and `PORTSCOPE_WIN_CERT_SHA256` as its approved leaf certificate fingerprint; the pin binds that name to the exact approved certificate rather than accepting a same-name certificate. Record the full subject in release evidence as well. These values are public policy data, not private credentials. Select exactly one credential mode: `PORTSCOPE_WIN_CERT_SHA1` for the existing Windows signing-store certificate, or `WIN_CSC_LINK`/`WIN_CSC_KEY_PASSWORD` (with the documented shared `CSC_` equivalents) for a permitted local credential file. Do not put real credential values in documentation.

Prefer hardware-backed or managed signing with a restricted Windows certificate-store identity. A PFX path is supported only when the credential issuer and organizational key-storage policy permit that credential form; support for loading a PFX does not make export of a non-exportable key legitimate. Microsoft describes both OV and EV signing and requires hardware protection for newly issued OV private keys. Signing does not guarantee that SmartScreen will suppress warnings. Some Electron/builder overview text still describes automatic EV reputation; Microsoft's current platform documentation explicitly says that EV no longer grants an immediate bypass. [Microsoft signing options](https://learn.microsoft.com/windows/apps/package-and-deploy/code-signing-options), [SmartScreen reputation](https://learn.microsoft.com/windows/apps/package-and-deploy/smartscreen-reputation).

Builder 26 also has a separate Azure signing backend, `win.azureSignOptions`, with account, certificate profile, endpoint and publisher configuration. It cannot be combined with `win.signtoolOptions`. No Azure account, identity validation, permission grant or cloud signing integration has been provisioned or verified here. A future backend must preserve the same post-build validation and review its authentication/rotation model; do not assume a long-lived leaf pin suits a service that rotates certificates frequently. [Builder v26 Azure signing](https://www.electron.build/v26/docs/features/code-signing/code-signing-win/).

### What must be signed and checked

Validate the final unpacked application executable, final NSIS setup, generated uninstaller and portable wrapper where built. Builder signs the uninstaller before embedding it in NSIS; validating only the outer setup is insufficient evidence for the installed application. Do not modify an artifact after signing. Generate update hashes, blockmaps and final checksum manifests from the final signed bytes, then validate every referenced file again during staging.

Builder 26 stages and signs `elevate.exe` after the application signing hook, embeds it in the NSIS archive, then copies those same bytes into `win-unpacked/resources/elevate.exe` during build finalization. The [release command](./scripts/release.cjs) therefore waits for the full build and separately verifies this finalized helper's publisher, certificate pin and timestamp before issuing checksum/signature evidence. A missing or invalid helper fails the release. The lab's post-build native-file inventory also includes it. The generated uninstaller has different handling: builder deletes its intermediate file after embedding, so its independent signature check remains part of the actual installed-application [acceptance procedure](./SIGNED_UPDATE_TESTING.md).

The release validator must fail for a missing/nonregular file, absent or invalid Authenticode signature, untrusted or unexpected publisher, unexpected certificate pin, absent timestamp, unsupported verification tooling or malformed verification output. Preserve detailed errors without logging secrets. A successful subprocess launch or nonempty signature object does not establish trust.

For an independent Windows SDK check, use the actual final artifact paths:

```powershell
signtool verify /pa /all /v /tw "<absolute-path-to-final-PortScope.exe>"
signtool verify /pa /all /v /tw "<absolute-path-to-final-setup.exe>"
Get-AuthenticodeSignature -LiteralPath "<absolute-path-to-final-setup.exe>" |
  Select-Object Status, StatusMessage, SignerCertificate, TimeStamperCertificate
```

`/pa` selects Authenticode policy; `/all` checks all signatures; `/tw` warns about a missing timestamp. Treat warnings and nonzero exits as a failed release gate, and separately compare the approved signer and certificate pin. Use an online clean Windows environment to exercise certificate-chain/revocation and timestamp validation. A hash match is not publisher authentication. [Microsoft SignTool verification](https://learn.microsoft.com/windows/win32/seccrypto/using-signtool-to-verify-a-file-signature), [SignTool options](https://learn.microsoft.com/dotnet/framework/tools/signtool-exe).

### Installed updater compatibility findings

The installed NSIS updater delegates signature checking to PowerShell. Its implementation returns without verification when `app-update.yml` or `publisherName` is missing. Its verifier also contains compatibility paths for older Windows/unsupported PowerShell, and accepts a common-name-only publisher when no distinguished-name fields are supplied. These observations come from the installed `NsisUpdater` and `windowsExecutableCodeSignatureVerifier` implementations, not an assumption about future versions.

PortScope therefore does not equate an upstream success result alone with production authenticity. Keep the upstream verifier enabled, require generated publisher metadata, require the separate strict publisher verification policy and retain the explicit production installation gate. Verification failures must never be converted into success, and a renderer preference or environment variable must not enable production installation. The existing Phase 7B negative integration case exercised the unmodified NSIS updater against a real unsigned installer and observed rejection; it did not install an update. See [UPDATES.md](./UPDATES.md) and [the Phase 7B report](./PHASE_7_REPORT.md).

## Secure credential management

Release credentials belong to a protected signing environment, never a pull-request job or developer preview build. Use an approved secret manager or protected CI environment with manual approval, restricted branch access, minimal service permissions and audit logs. Prefer short-lived identity grants where the signing service supports them. Do not give ordinary PR workflows access to signing keys or release upload permissions.

Inject credential paths/passwords only for the signing process. Materialize secret files outside the checkout, restrict access to the build account and remove them with the ephemeral runner after signing. Base64 is encoding, not encryption. Do not put private-key material, `.pfx`, `.p12`, `.p8`, passwords or tokens into configuration, command transcripts, test fixtures, build metadata, release artifacts or screenshots. Public certificate pins and subjects can be retained in reviewed policy/evidence. A `.gitignore` entry is a secondary safeguard, not a secret manager.

**PFX password compatibility guard:** the installed builder's diagnostic masking joins command arguments into text and can leave part of a password visible when it contains whitespace or quotes; it also exempts a particular backslash-prefixed value. Production and lab preflight therefore accept only nonempty printable ASCII passwords (characters 33–126), excluding single/double quotes and backslashes. Values are rejected before signing, never printed, trimmed or silently changed. This applies to Windows PFX sources and macOS `CSC_LINK` PFX/P12 sources; it does not reduce the required certificate trust, key strength or signature checks. Use a long, randomly generated password within this set, or the supported provisioned certificate-store route on Windows. If an existing PFX uses another format, have its authorized custodian securely re-export it with a compatible password outside the checkout; do not put the original password in a command transcript. Keep this guard until the installed upstream masking behavior is corrected and verified.

The PortScope wrapper injects passwords through the signing process environment. The installed Windows signing tool subsequently receives its password through its own argument interface; protected runners must therefore prevent unrelated users/process monitors from reading signing subprocess arguments. Diagnostic masking and input validation are additional safeguards, not substitutes for an isolated signing environment.

Set the password variable corresponding to the selected PFX source. If both `CSC_KEY_PASSWORD` and `WIN_CSC_KEY_PASSWORD` are present, both must be valid and identical: installed builder prefers the Windows-specific variable even when `CSC_LINK` supplies the file. A stale or empty override is rejected before building.

Do not dump process environments when diagnosing signing failures. Confirm required variable names are present without printing their contents. Avoid shared developer certificate-store discovery in release jobs. Keep certificate creation, test trust, application installation and cleanup inside the designated disposable environment.

## Isolated development signing

The controlled signed-upgrade lab is separate from production and from the Phase 7B non-installing integrity harness. Its commands and evidence format are documented in [RELEASE_READINESS.md](./RELEASE_READINESS.md) and the lab procedure. No test certificate should be generated or trusted on the development host.

Required isolation is a disposable Windows guest with a snapshot or an equivalently dedicated disposable test machine, a separate test account, sufficient disk space, signing tools and a way to discard the entire environment. A process flag, ordinary temporary directory or environment variable on the developer's machine is not isolation. Do not alter the host's CurrentUser or LocalMachine trust stores, install a root certificate on the host or disable any Windows/Electron verification policy.

Inside the disposable guest only, a short-lived test code-signing certificate may be generated and trusted for that guest's test account. Keep its private key there, use a unique explicitly developmental publisher/application identity, and bind the test updater to the guest's localhost server in test-only main-process code. Keep the normal NSIS verifier active and additionally require the expected test signer. The test application's identity/profile and output directories must not collide with PortScope production. VM destruction removes the local trust and credentials; exporting the guest's trust root to a client machine is prohibited.

A locally trusted test certificate proves that the application's installed update path can work under a controlled trust policy. It does not prove public Authenticode trust, CA identity validation, SmartScreen reputation, production timestamp availability or successful signed production distribution. Use legitimate production credentials on a clean machine for the final client-facing gate.

### Installed upgrade acceptance sequence

1. Record the guest OS, architecture, snapshot, test identity, certificate validity/pin and tool versions. Verify signatures on both isolated versions before installation.
2. Install **0.1.0**, launch from its installed path and verify the reported version. Set theme/sidebar preferences and record their persisted values.
3. With no device session active, check the guest-local feed for **0.1.1**, explicitly confirm download, observe progress and validate metadata integrity and publisher trust.
4. Attempt installation during a simulator session and verify it is refused. Disconnect, request installation again and explicitly confirm restart through the application.
5. Wait for setup and relaunch to finish. Verify the installed executable and application report **0.1.1**, retained preferences, simulator PING/VERSION and loss/recovery, read-only native discovery, and clean shutdown.
6. Uninstall through the actual generated uninstaller, verify the installation is removed and discard the guest. Record the deliberate preference-retention policy separately from executable removal.

Repeat failure cases from a clean **0.1.0** snapshot: unsigned installer, signed installer from an unexpected publisher, changed installer bytes, old/equal versions, invalid/missing metadata and an interrupted transfer. After each rejection, launch the still-installed 0.1.0 and check simulator operation. Record the rejection code and installed binary hash/version; a download-harness assertion alone cannot prove an installed application survived a failed upgrade.

If there is no disposable Windows guest, no authorized test trust or no credential, stop only the dependent installation experiment. Complete configuration, fail-closed checks, tests and documentation, and record the exact missing prerequisite. Never report the sequence above as executed merely because it is scripted.

## macOS signing and notarization

Direct DMG/ZIP distribution requires a **Developer ID Application** certificate/private key and the correct Apple Team ID. Developer ID Installer is for PKG and is not required by PortScope's current DMG/ZIP targets. Native macOS runners need Xcode command-line tools, signing identity access and notarization credentials. Use the same reviewed application identity/team across update versions. [Builder v26 macOS signing](https://www.electron.build/v26/docs/features/code-signing/code-signing-mac/).

Use a dedicated disposable macOS signing runner. In the installed builder, importing `CSC_LINK` creates a temporary signing keychain and adjusts that build user's keychain search list, including builder's bundled certificate chain. It schedules removal of the temporary signing keychain, but this is not a claim of zero keychain side effects on a personal machine. Without `CSC_LINK`, builder uses the existing selected `CSC_KEYCHAIN` or keychain search list. No macOS signing/import command was executed on the development host during this phase. The notarization helper masks credential arguments in its diagnostic command display; keep broader CI environment dumps disabled as well.

Production configuration explicitly supplies `PORTSCOPE_APPLE_IDENTITY` as the full Developer ID Application identity and `PORTSCOPE_APPLE_TEAM_ID` instead of the preview's `identity: null`, keeps `hardenedRuntime: true`, points to minimal main/inherited entitlement files and enables notarization. For Electron 45, the prepared entitlement policy allows V8 JIT and omits debugger attachment, unsigned executable memory, disabled library validation and unrelated camera/audio/location/USB permissions. Native serial bindings must be signed with the same application identity. This is a minimal policy to validate on actual signed x64 and arm64 builds, not a claim that native loading has already passed under that policy. The Chromium renderer sandbox and Apple's App Sandbox are different mechanisms; this direct-distribution configuration does not add App Sandbox entitlements. [Builder v26 macOS fields](https://www.electron.build/v26/docs/api/app-builder-lib.interface.macconfiguration/), [Apple hardened runtime](https://developer.apple.com/documentation/security/hardened-runtime).

Installed builder 26.18.0 accepts one complete notarization method:

- `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID`.
- `APPLE_API_KEY` as a **real `.p8` file path**, plus `APPLE_API_KEY_ID` and `APPLE_API_ISSUER`.
- `APPLE_KEYCHAIN_PROFILE` and, where required, `APPLE_KEYCHAIN`.

The PortScope production wrapper supports the first two complete methods (Apple ID or API key), not the installed builder's optional keychain-profile method. Select one deliberately. The installed implementation passes `APPLE_API_KEY` to `notarytool --key`; despite a base64 example in one v26 web page, it is not decoded by this path. Likewise, installed builder can skip notarization with only a warning when credentials are absent even if `notarize: true`; the production wrapper enforces preflight and validates the resulting ticket. Builder's identity selector rejects the `Developer ID Application:` prefix, so the wrapper validates the full supplied identity and passes only its remaining name/team qualifier to builder. Final verification still requires a real Developer ID Application authority and the approved team. [Builder notarization reference](https://www.electron.build/v26/docs/features/code-signing/notarization/).

Apple requires valid Developer ID signatures on distributed executables, hardened runtime, secure timestamps and no debug `get-task-allow` entitlement. Notarization submits the application to Apple's service; it is distinct from signing. Retain the accepted submission record and validate the stapled ticket. A ZIP itself cannot be stapled: the app inside it must already carry the ticket before creating the update ZIP. [Apple notarization requirements](https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution/).

Builder 26.18.0 notarizes/staples the application but its DMG target only signs the disk image. [The DMG completion hook](./scripts/notarize-dmg.cjs) therefore submits and staples the DMG separately, then regenerates its blockmap and replaces the artifact event's update information before the publisher reads it. This ordering prevents a stapled disk image from retaining hashes for the earlier bytes. The hook uses the installed builder's notarization dependency and blockmap implementation; [regression tests](./mac-release.test.cjs) cover sequencing, failure propagation and the inspected builder lifecycle. Reaudit these transitive APIs when upgrading builder. Final metadata/staging validation still checks the signed/stapled files. This prepared path has not executed on macOS here.

Run these checks against the actual output on macOS, then test installation and the downloaded update on clean Intel and Apple Silicon machines:

```sh
codesign --verify --deep --strict --verbose=2 "/absolute/path/PortScope.app"
codesign --display --verbose=4 "/absolute/path/PortScope.app"
codesign --display --entitlements :- "/absolute/path/PortScope.app"
spctl --assess --type execute --verbose=4 "/absolute/path/PortScope.app"
xcrun stapler validate "/absolute/path/PortScope.app"
```

Compare TeamIdentifier, bundle identifier and authorities to the approved values, inspect helper/native-code signatures and ensure hardened-runtime flags/timestamps are present. Do not use `--deep` as a substitute for correct inside-out signing; the command above uses it only for verification. Keep the existing separate `latest-x64-mac.yml` and `latest-arm64-mac.yml` channels and both DMG/ZIP assets. Squirrel.Mac requires a signed application and the ZIP update artifact. [Builder auto-update targets](https://www.electron.build/v26/docs/features/auto-update/), [Electron signing and updater requirements](https://www.electronjs.org/docs/latest/tutorial/code-signing).

## Linux integrity and publisher trust

Current Linux previews provide SHA-256 manifests and SHA-512 update metadata. These detect accidental corruption and mismatched artifacts; an attacker replacing both files and hashes defeats that alone. A fixed HTTPS GitHub source reduces redirection risk but does not replace protected publishing credentials or artifact publisher authentication.

AppImage supports embedded signatures, but displaying its signature is not validation. A trusted external verifier and independently distributed trusted key are required. The installed electron-updater AppImage path is not treated as such a trust policy; PortScope leaves installation disabled. A future implementation must specify its verifier, key distribution, revocation, rotation and failure behavior before release. [AppImage signature documentation](https://docs.appimage.org/packaging-guide/optional/signatures.html).

PortScope DEB updates remain manual even though the upstream updater supports DEB. Installing a local `.deb` is not equivalent to receiving it from an authenticated APT repository. A future repository must sign Release/InRelease metadata and configure a scoped trusted repository key; do not globally trust an arbitrary key or use insecure repository options. No repository key, permission change or driver installation is performed by PortScope. [Debian apt-secure](https://manpages.debian.org/bookworm/apt/apt-secure.8.en.html).

## Certificate renewal and release operations

Track credential owner, provider, expiry, timestamp service, protected storage location and approved identities in the organization's secret inventory. Keep evidence of the public certificate chain and validation results with each immutable release. Alert well before expiry, rotate credentials in a protected environment and test renewal before existing credentials expire.

A new certificate normally changes the leaf SHA-256 pin even when the publisher subject stays the same. Update any approved pins through code review and plan a signed transition that already-installed clients can authenticate. Do not silently accept every new leaf or relax publisher matching when renewal fails. Subject/team changes require a separate compatibility/migration plan and an old-version upgrade test. On suspected compromise, revoke the credential with its issuer, disable the affected release path and investigate prior artifacts; do not automatically reinstall or downgrade clients.

Timestamping can preserve validation of code signed while a certificate was valid, subject to chain/revocation policy; it is not a replacement for renewing credentials used for new releases. Verify renewal using actual installed upgrades and retain timestamp evidence.

Before client presentation, obtain the signed production credentials and disposable test environment, execute and record the complete installed upgrade/negative-test sequence, verify macOS/Linux claims on their own native environments, review remaining development-tool advisories and approve trusted release infrastructure. Successful unit tests, unsigned package launches and real download integration remain useful evidence but do not satisfy those outstanding signed-installation gates.
