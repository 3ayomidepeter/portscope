# Disposable Windows signed-update acceptance test

This is a **development certificate lab**, not publicly trusted production signing. Its purpose is to make the installed application upgrade test reproducible when a disposable Windows VM is available. No certificate, trust-store mutation, installer execution or successful signed upgrade is implied by committing these scripts. See [RELEASE_READINESS.md](./RELEASE_READINESS.md) for actual execution evidence and blockers.

## Isolation prerequisites

Use a newly created, dedicated Windows x64 VM with a local test account. Snapshot it before testing; do not map host certificate stores, credentials, production user profiles or writable host project folders into the guest. Copy the repository into the guest. Install Node/npm and the Windows build prerequisites from [PACKAGING.md](./PACKAGING.md), then run `npm.cmd ci`. Use the VM console for every command below. Never execute the initialization commands on a development workstation, shared server or production machine.

The guest's administrator must permit execution of these reviewed local PowerShell lab scripts under the guest's policy. No helper uses `-ExecutionPolicy Bypass` or changes a persistent execution-policy setting. The signature-inspection subprocess uses process-only `RemoteSigned`; enforced Group Policy still takes precedence. If policy blocks a helper, initialization/build/runtime verification fails closed; provision an appropriate dedicated guest or sign the helper scripts under its policy. Do not bypass production signature verification to work around this prerequisite.

The PowerShell helper requires both recognized virtual hardware and an exact machine-name acknowledgement before any action. Hardware detection is a guardrail, **not proof of isolation**: the operator must verify that this is the intended disposable guest. There is deliberately no bypass for unrecognized hardware; use a supported disposable guest or review its detection separately. No `LocalMachine` trust store is changed. All temporary trust is confined to `CurrentUser` inside the guest.

The lab build has a different application ID (`com.portscope.signinglab`), name (`PortScope Signing Lab`), executable and per-run user-data directory. It cannot update the normal PortScope installation. It uses the existing production React UI, preload, IPC, connection manager, native discovery and `ProductionUpdates` service. An explicit lab-only build config replaces only the provider factory and main entry. Ordinary builds have no feed, policy or environment-variable switch enabling this provider.

The lab uses **unmodified `NsisUpdater` authentication**, followed by a fail-closed Authenticode verification of the exact publisher and SHA-256 certificate fingerprint. The temporary self-signed certificate is trusted only inside the disposable VM. The lab allows the temporary certificate without requiring a production timestamp; that exception belongs only to the lab callback. Production verification always requires its production policy. SHA-512 artifact integrity is still enforced by electron-updater, and installation remains user-confirmed and blocked during active device sessions.

## 1. Initialize the guest and build genuine signed fixtures

Run from the copied repository in the guest. `Preflight` is read-only:

```powershell
powershell.exe -NoProfile -File scripts/signing-lab.ps1 -Action Preflight -AcknowledgeDisposableVm $env:COMPUTERNAME
powershell.exe -NoProfile -File scripts/signing-lab.ps1 -Action Initialize -AcknowledgeDisposableVm $env:COMPUTERNAME
```

`Initialize` prompts for a new temporary PFX password, validates its format before creating a key or changing trust, creates a seven-day RSA code-signing certificate, protects its local directory with an account-only ACL (plus SYSTEM), exports the private PFX there, and imports only the public certificate into the guest user's Root and TrustedPublisher stores. Use a long, randomly generated password consisting of printable ASCII characters 33–126, excluding whitespace, single/double quotes and backslashes. This restriction prevents partial password exposure in the installed builder's diagnostic masking; a rejected value is never printed or silently changed. The private directory is under `%LOCALAPPDATA%\PortScopeSigningLab\<id>`, outside the repository. A public-identity state path is printed. Record that path, not the password:

```powershell
$labState = 'C:\Users\VMUSER\AppData\Local\PortScopeSigningLab\PRINTED-ID\lab-state.json'
powershell.exe -NoProfile -File scripts/signing-lab.ps1 -Action Build -StateFile $labState -AcknowledgeDisposableVm $env:COMPUTERNAME
```

The password is prompted and validated again, injected into the child build process environment, and removed/restored afterward. The Node build entry also validates both password variables before invoking the signer. PortScope does not serialize it into configuration files or manifests or include it in its wrapper command. The installed signing tool uses its own password argument interface, so keep process inspection restricted to the dedicated guest account; do not record or export signing subprocess command lines. The build signs the real app and NSIS setup, verifies their identities, and produces **0.1.0 and 0.1.1** sequentially under `release/signing-lab/run-*/`. Source manifest/lockfile hashes are checked before and after; their version is never changed. Existing normal `out` and release artifacts are not overwritten. Both versions must finish before the lab server accepts their manifest.

The manifest contains public publisher/fingerprint data, artifact paths/sizes/hashes and signature evidence, never the PFX or password. Windows-only native prebuild filtering retains the Windows x64 serial binding; foreign ELF/Mach-O binaries are excluded before Authenticode signing. The build verifies every packaged EXE/DLL/NODE plus the installer and requires generated `app-update.yml` to contain the exact publisher and lab feed, so upstream publisher checking cannot silently be omitted. Electron-builder also generates `latest.yml` and blockmaps; the existing checksum validator checks their file references and SHA-512 values. Each version's manifest lists the exact installer path. Builders may contact their configured timestamp service; a network or signing failure must be investigated, not suppressed.

A safe compile-only check is available on the development host: `node scripts/signing-lab-compile-check.cjs`. It compiles the real lab entry/provider with explicitly impossible public test placeholders into a fresh ignored directory, verifies provider selection and isolated profile code, and creates no certificate, PFX, installer or trust entry. Passing this check does **not** establish successful signing or installation.

## 2. Install and establish the baseline

1. Record VM OS/build, Node/Electron/builder/updater versions, current UTC time, the run manifest and its hashes.
2. Run the manifest's **0.1.0** setup executable interactively. Use its per-user default and a fresh lab-only installation directory. Confirm the displayed product is **PortScope Signing Lab**.
3. Launch the **installed** application from its Start menu shortcut. Do not launch `win-unpacked` for this acceptance step. Record the installed executable path and Settings version **0.1.0**. Confirm the development signing label in the window and update panel.
4. Change the theme to light and collapse the sidebar. Close/reopen and verify both persisted. Turn automatic update checks off so every subsequent action is explicit.
5. Connect SIM-01, send PING and VERSION, simulate a disconnect and reconnect, then disconnect normally. Refresh physical ports and record the actual result, including zero devices if applicable. Do not open a physical port or send hardware commands.
6. Capture the installed executable's SHA-256 and Authenticode result. Keep a copy of this evidence for comparison after each rejected update.

```powershell
$installed = 'C:\Users\VMUSER\AppData\Local\Programs\PortScope Signing Lab\PortScope Signing Lab.exe'
Get-FileHash -LiteralPath $installed -Algorithm SHA256
Get-AuthenticodeSignature -LiteralPath $installed | Format-List Status,StatusMessage,SignerCertificate,TimeStamperCertificate
```

Use the **actual selected installation path**, not an assumed default. Nothing in these scripts automatically runs an installer or confirms a restart dialog.

## 3. Rejection cases before upgrading

Set `$manifest` to the completed signed pair's printed manifest. In a separate guest terminal, run one server scenario at a time; stop it with Ctrl+C before switching. The installed lab always requests the same compiled URL, `http://127.0.0.1:43187/good/`; only the test server changes its response. Port conflicts fail instead of selecting an arbitrary server. The server binds only IPv4 loopback and serves only validated generated fixture artifacts.

```powershell
$manifest = 'C:\PortScope\release\signing-lab\run-PRINTED\manifest.json'
node scripts/signing-lab-server.cjs $manifest corrupt
```

| Server input | Required installed-application observation |
| --- | --- |
| `corrupt` | Check offers 0.1.1; explicit download fails integrity validation and never enables install. |
| `older` | The feed advertises 0.0.9; no downgrade/download/install is offered. |
| `equal` | The feed advertises 0.1.0; no update is offered. |
| `malformed` | Invalid YAML is reported as an update error; no download/install occurs. |
| `missing` | Missing metadata is reported; the application remains usable. |
| `interrupted` | Download fails; no partial artifact is installed. |
| `slow` | Click Cancel during visible progress; no installation occurs; an explicit new check/download can recover. |

For **unsigned rejection**, generate the existing genuinely unsigned pair inside the VM with `npm.cmd run test:updates:build` (its preview path deliberately excludes signing credentials). Serve its 0.1.1 output directory as the optional negative artifact directory:

```powershell
node scripts/signing-lab-server.cjs $manifest good 'C:\PortScope\release\update-e2e\run-PRINTED\0.1.1'
```

For **unexpected publisher rejection**, run `Initialize` again to create a second temporary VM identity, then `Build` with that second state. Keep the first identity's 0.1.0 application installed. Serve the second identity's genuinely signed 0.1.1 directory using the same optional argument. The second certificate is locally trusted but has a different publisher and fingerprint; both identities must not be accepted interchangeably. No signature verifier is replaced, and metadata hashes remain correct so this tests publisher authentication rather than corruption. Keep both state paths for cleanup.

After **every** failed case, stop the server, close/reopen the installed app, and record that version remains 0.1.0, the installed executable hash is unchanged, preferences are retained, PING/VERSION still work and discovery still completes. An error message alone does not establish that the installed application survived. If it changed, stop and preserve evidence; do not proceed to a client demonstration.

## 4. Actual signed 0.1.0 → 0.1.1 upgrade

Start the server with the original publisher's pair:

```powershell
node scripts/signing-lab-server.cjs $manifest good
```

1. In installed 0.1.0 Settings, click **Check for updates** and record version 0.1.1 and release information.
2. Explicitly click **Download update**, observe intermediate progress and completion. Record the retained cache artifact's signature/size/hash where available; the manifest records the corresponding source artifact evidence.
3. Connect SIM-01 and verify **Restart and install** is unavailable. Disconnect, click it, cancel the native confirmation once and confirm the app remains running. Click again and explicitly confirm the restart.
4. Wait for the genuine NSIS installation and relaunch. Record the installed executable path, Settings version **0.1.1**, signature identity and hash. Verify this is the same installation directory, not an unpacked fixture or a second app.
5. Confirm retained light theme/sidebar preferences, functioning simulator PING/VERSION and loss/recovery, read-only native serial discovery, and normal shutdown/relaunch without a development server.
6. Stop the server. Its request evidence is written next to the run manifest. Confirm the updated installed app still starts offline.
7. Before uninstalling, locate and inspect the **installed uninstaller's** Authenticode publisher and signature. Builder signs the uninstaller before embedding it but deletes its intermediate file; app/setup verification does not independently prove the installed uninstaller's identity. Then uninstall **PortScope Signing Lab** through Windows Installed Apps. Verify the installed executable/shortcut are removed and ordinary PortScope is untouched. Record actual uninstall behavior; lab preferences may remain because normal uninstall intentionally preserves user data.

Actual installation, restart and uninstall success require observed evidence. The previous Phase 7B non-installable download harness is complementary and does not satisfy this procedure.

## 5. Evidence, cleanup and external blockers

Record one row per action/case with UTC time, expected result, actual result, pass/fail/blocked, screenshots or log paths, installed version, executable SHA-256, Authenticode status/publisher, and whether simulator/discovery/preferences passed. Keep manifests, generated checksum files, signature evidence and server request logs. Exclude credentials, private PFX files, passwords and device identifiers from exported evidence. Tests that were not executed must remain **blocked** or **unverified**, never “passed by configuration.”

After uninstall, remove temporary keys and guest-user trust with each recorded state:

```powershell
powershell.exe -NoProfile -File scripts/signing-lab.ps1 -Action Cleanup -StateFile $labState -AcknowledgeDisposableVm $env:COMPUTERNAME
```

Cleanup checks identity before removing that certificate, its private key and exported PFX. It does not recursively delete directories. **Discard the VM or revert the clean snapshot** afterward, including all private keys, cached installers and lab profiles. Never export the guest trust configuration to the host. If any action failed midway, preserve only non-secret evidence and discard the VM; do not improvise broad trust-store cleanup.

Current prerequisites that must be supplied externally are a verified disposable Windows VM, an operator authorized to initialize trust inside that guest, and sufficient build resources. Publicly trusted release acceptance additionally needs legitimate production credentials, protected signing infrastructure, trusted release approval/publication and timestamp/signature verification under the [production policy](./SIGNING.md). A successful disposable development-certificate upgrade would prove the controlled installation mechanism, not public publisher trust, SmartScreen reputation, client deployment readiness or macOS/Linux update behavior.
