[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][ValidateSet('Preflight', 'Initialize', 'Validate', 'Build', 'Cleanup')][string]$Action,
  [string]$StateFile,
  [string]$AcknowledgeDisposableVm
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

function Read-SigningPassword([string]$Prompt) {
  $entered = Read-Host $Prompt -AsSecureString
  $pointer = [IntPtr]::Zero
  try {
    if ($entered.Length -eq 0) { throw 'A nonempty temporary PFX password is required.' }
    # Inspect characters without producing a managed plaintext string. Match
    # release-policy.cjs and reject values the installed builder cannot mask.
    $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($entered)
    for ($index = 0; $index -lt $entered.Length; $index++) {
      $character = [Runtime.InteropServices.Marshal]::ReadInt16($pointer, $index * 2)
      if ($character -lt 33 -or $character -gt 126 -or $character -in @(34, 39, 92)) { throw 'PFX password must use printable ASCII without whitespace, quotes or backslashes; this prevents credential exposure in signing-tool diagnostics.' }
    }
    return $entered
  } catch {
    $entered.Dispose()
    throw
  } finally {
    if ($pointer -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer) }
  }
}

function Assert-DisposableVm {
  if ($env:OS -ne 'Windows_NT') { throw 'The signing lab requires Windows.' }
  $computer = Get-CimInstance -ClassName Win32_ComputerSystem
  $description = "$($computer.Manufacturer) $($computer.Model)"
  $virtual = $description -match '(?i)VMware|VirtualBox|Virtual Machine|QEMU|KVM|Xen|Parallels|Amazon EC2|Google Compute Engine'
  if (-not $virtual) { throw 'No recognized virtual machine hardware was found. Refusing certificate/trust changes. Use a disposable Windows VM.' }
  if ($AcknowledgeDisposableVm -cne $env:COMPUTERNAME) { throw 'Explicitly acknowledge this disposable VM by passing -AcknowledgeDisposableVm with its exact COMPUTERNAME. Never acknowledge a host machine.' }
  return $description
}

function Read-LabState {
  if (-not $StateFile) { throw 'StateFile is required.' }
  $stateItem = Get-Item -LiteralPath $StateFile
  if ($stateItem.PSIsContainer -or ($stateItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'StateFile must be a regular file.' }
  $state = Get-Content -LiteralPath $stateItem.FullName -Raw | ConvertFrom-Json
  $expectedDirectory = Join-Path (Join-Path $env:LOCALAPPDATA 'PortScopeSigningLab') $state.id
  if ($state.kind -cne 'DISPOSABLE-VM-ONLY' -or $state.computerName -cne $env:COMPUTERNAME -or $state.id -cnotmatch '^[a-f0-9]{32}$' -or $state.directory -cne $expectedDirectory -or $stateItem.FullName -cne (Join-Path $expectedDirectory 'lab-state.json')) { throw 'State does not belong to this disposable VM lab directory.' }
  if ($state.thumbprint -cnotmatch '^[A-Fa-f0-9]{40}$' -or $state.certificateSha256 -cnotmatch '^[A-Fa-f0-9]{64}$' -or $state.publisher -cne "PortScope Development Only $($state.id)" -or $state.pfxPath -cne (Join-Path $expectedDirectory 'development-only.pfx')) { throw 'Invalid development-only identity.' }
  return $state
}

try {
  $hardware = Assert-DisposableVm
  if ($Action -eq 'Preflight') {
    [ordered]@{ computerName = $env:COMPUTERNAME; virtualHardware = $hardware; eligible = $true; trustChanged = $false; warning = 'Hardware detection is a guardrail, not proof of isolation. Snapshot and discard the VM.' } | ConvertTo-Json
    exit 0
  }
  if ($Action -eq 'Initialize') {
    $id = [guid]::NewGuid().ToString('N')
    $directory = Join-Path (Join-Path $env:LOCALAPPDATA 'PortScopeSigningLab') $id
    New-Item -ItemType Directory -Path $directory | Out-Null
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    & icacls.exe $directory '/inheritance:r' '/grant:r' "$($sid):(OI)(CI)F" 'SYSTEM:(OI)(CI)F' | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Could not restrict the private lab credential directory.' }
    $publisher = "PortScope Development Only $id"
    $password = Read-SigningPassword 'New temporary lab PFX password (do not reuse a production secret)'
    $certificate = New-SelfSignedCertificate -Type CodeSigningCert -Subject "CN=$publisher" -CertStoreLocation 'Cert:\CurrentUser\My' -KeyAlgorithm RSA -KeyLength 3072 -HashAlgorithm SHA256 -KeyExportPolicy Exportable -NotAfter (Get-Date).AddDays(7)
    $pfxPath = Join-Path $directory 'development-only.pfx'
    $publicPath = Join-Path $directory 'development-only.cer'
    # Public certificate only enters CurrentUser trust, inside this acknowledged VM.
    Export-PfxCertificate -Cert $certificate -FilePath $pfxPath -Password $password | Out-Null
    Export-Certificate -Cert $certificate -FilePath $publicPath | Out-Null
    $hash = [Security.Cryptography.SHA256]::Create()
    try { $certificateSha256 = ([BitConverter]::ToString($hash.ComputeHash($certificate.RawData))).Replace('-', '') } finally { $hash.Dispose() }
    $state = [ordered]@{ kind = 'DISPOSABLE-VM-ONLY'; id = $id; computerName = $env:COMPUTERNAME; virtualHardware = $hardware; directory = $directory; pfxPath = $pfxPath; publisher = $publisher; thumbprint = $certificate.Thumbprint; certificateSha256 = $certificateSha256; expiresAt = $certificate.NotAfter.ToUniversalTime().ToString('o'); createdAt = [DateTime]::UtcNow.ToString('o') }
    $statePath = Join-Path $directory 'lab-state.json'
    [IO.File]::WriteAllText($statePath, ($state | ConvertTo-Json), (New-Object Text.UTF8Encoding($false)))
    Import-Certificate -FilePath $publicPath -CertStoreLocation 'Cert:\CurrentUser\Root' | Out-Null
    Import-Certificate -FilePath $publicPath -CertStoreLocation 'Cert:\CurrentUser\TrustedPublisher' | Out-Null
    $password.Dispose()
    Write-Output "DEVELOPMENT_ONLY_LAB_STATE=$statePath"
    exit 0
  }
  $state = Read-LabState
  if ($Action -eq 'Cleanup') {
    foreach ($store in @('Root', 'TrustedPublisher', 'My')) {
      $certificatePath = "Cert:\CurrentUser\$store\$($state.thumbprint)"
      if (Test-Path -LiteralPath $certificatePath) {
        $certificate = Get-Item -LiteralPath $certificatePath
        if ($certificate.Subject -cne "CN=$($state.publisher)") { throw 'Certificate identity mismatch; refusing deletion.' }
        if ($store -eq 'My') { Remove-Item -LiteralPath $certificatePath -DeleteKey } else { Remove-Item -LiteralPath $certificatePath }
      }
    }
    foreach ($file in @($state.pfxPath, (Join-Path $state.directory 'development-only.cer'))) { if (Test-Path -LiteralPath $file) { Remove-Item -LiteralPath $file } }
    Write-Output 'Temporary lab credentials and CurrentUser trust removed. Discard the VM to finish cleanup.'
    exit 0
  }
  if ([DateTime]::Parse($state.expiresAt).ToUniversalTime() -le [DateTime]::UtcNow) { throw 'The temporary lab certificate expired.' }
  foreach ($store in @('My', 'Root', 'TrustedPublisher')) {
    $certificate = Get-Item -LiteralPath "Cert:\CurrentUser\$store\$($state.thumbprint)"
    if ($certificate.Subject -cne "CN=$($state.publisher)") { throw 'Development certificate identity mismatch.' }
  }
  $signer = Get-Item -LiteralPath "Cert:\CurrentUser\My\$($state.thumbprint)"
  if (-not $signer.HasPrivateKey) { throw 'The temporary private key is unavailable.' }
  $hash = [Security.Cryptography.SHA256]::Create()
  try { $actualPin = ([BitConverter]::ToString($hash.ComputeHash($signer.RawData))).Replace('-', '') } finally { $hash.Dispose() }
  if ($actualPin -cne $state.certificateSha256) { throw 'The temporary certificate fingerprint differs from the recorded identity.' }
  if ($Action -eq 'Validate') { Write-Output 'Disposable VM and short-lived development signing identity validated.'; exit 0 }
  $password = Read-SigningPassword 'Temporary lab PFX password'
  $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($password)
  $keys = @('CSC_LINK', 'WIN_CSC_LINK', 'CSC_KEY_PASSWORD', 'WIN_CSC_KEY_PASSWORD', 'CSC_NAME', 'WIN_CSC_NAME', 'CSC_IDENTITY_AUTO_DISCOVERY')
  $previous = @{}
  foreach ($key in $keys) { $previous[$key] = [Environment]::GetEnvironmentVariable($key, 'Process'); [Environment]::SetEnvironmentVariable($key, $null, 'Process') }
  try {
    $env:CSC_LINK = $state.pfxPath; $env:WIN_CSC_LINK = $state.pfxPath
    $env:CSC_KEY_PASSWORD = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer)
    $env:WIN_CSC_KEY_PASSWORD = $env:CSC_KEY_PASSWORD
    $env:CSC_IDENTITY_AUTO_DISCOVERY = 'false'
    & node (Join-Path $PSScriptRoot 'signing-lab-build.cjs') $StateFile $AcknowledgeDisposableVm
    if ($LASTEXITCODE -ne 0) { throw "Lab build failed with exit code $LASTEXITCODE" }
  } finally {
    foreach ($key in $keys) { [Environment]::SetEnvironmentVariable($key, $previous[$key], 'Process') }
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)
    $password.Dispose()
  }
} catch { Write-Error $_; exit 1 }
