param([Parameter(Mandatory = $true)][string]$ArtifactPath)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

try {
  $item = Get-Item -LiteralPath $ArtifactPath -Force
  if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Artifact is not a regular file' }
  $signature = Get-AuthenticodeSignature -LiteralPath $item.FullName
  $result = [ordered]@{
    path = $ArtifactPath
    status = [string]$signature.Status
    signatureType = [string]$signature.SignatureType
    fileSha256 = (Get-FileHash -LiteralPath $item.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
  }
  if ($signature.Status -eq 'Valid' -and $signature.SignatureType -eq 'Authenticode') {
    $certificate = $signature.SignerCertificate
    if ($null -eq $certificate) { throw 'Windows did not return a signing certificate' }
    $result.certificateDer = [Convert]::ToBase64String($certificate.RawData)
    $result.ekus = @($certificate.Extensions | Where-Object { $_.Oid.Value -eq '2.5.29.37' } | ForEach-Object { $_.EnhancedKeyUsages } | ForEach-Object { $_.Value })

    # Read only the bounded PE certificate table, not the whole installer. A
    # certificate's SignatureAlgorithm is its issuer's algorithm, NOT the file
    # digest. Decode the actual PKCS#7 signer to verify the latter accurately.
    Add-Type -AssemblyName System.Security
    $stream = [IO.File]::Open($item.FullName, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
    $reader = [IO.BinaryReader]::new($stream)
    try {
      if ($reader.ReadUInt16() -ne 0x5A4D -or $stream.Length -lt 64) { throw 'Not a Windows PE executable' }
      $stream.Position = 60
      $peOffset = $reader.ReadUInt32()
      if ($peOffset -gt $stream.Length - 168) { throw 'Invalid PE header offset' }
      $stream.Position = $peOffset
      if ($reader.ReadUInt32() -ne 0x00004550) { throw 'Invalid PE signature' }
      $stream.Position = $peOffset + 24
      $magic = $reader.ReadUInt16()
      if ($magic -eq 0x10B) { $securityOffset = $peOffset + 24 + 128 }
      elseif ($magic -eq 0x20B) { $securityOffset = $peOffset + 24 + 144 }
      else { throw 'Unsupported PE optional header' }
      $stream.Position = $securityOffset
      $tableOffset = $reader.ReadUInt32()
      $tableSize = $reader.ReadUInt32()
      if ($tableOffset -eq 0 -or $tableSize -lt 8 -or $tableSize -gt 4MB -or ([long]$tableOffset + $tableSize) -gt $stream.Length) { throw 'Invalid or excessive PE certificate table' }
      $stream.Position = $tableOffset
      $certificateSize = $reader.ReadUInt32()
      $revision = $reader.ReadUInt16()
      $type = $reader.ReadUInt16()
      if ($revision -ne 0x0200 -or $type -ne 0x0002 -or $certificateSize -lt 8 -or $certificateSize -gt $tableSize) { throw 'Invalid Authenticode certificate entry' }
      $cms = [Security.Cryptography.Pkcs.SignedCms]::new()
      $cms.Decode($reader.ReadBytes($certificateSize - 8))
      if ($cms.SignerInfos.Count -ne 1) { throw 'Expected one primary Authenticode signer' }
      $signer = $cms.SignerInfos[0]
      $result.digestAlgorithms = @([string]$signer.DigestAlgorithm.Value)
      $result.signerCertificateMatches = [Convert]::ToBase64String($signer.Certificate.RawData) -ceq $result.certificateDer
      $timestampDigests = @()
      $timestampInfo = @()
      $timestampCertificateMatches = $false
      foreach ($attribute in $signer.UnsignedAttributes) {
        if ($attribute.Oid.Value -eq '1.3.6.1.4.1.311.3.3.1') {
          foreach ($value in $attribute.Values) {
            $timestamp = [Security.Cryptography.Pkcs.SignedCms]::new()
            $timestamp.Decode($value.RawData)
            if ($timestamp.ContentInfo.ContentType.Value -ne '1.2.840.113549.1.9.16.1.4') { throw 'Unexpected RFC 3161 timestamp content type' }
            $timestampInfo += [Convert]::ToBase64String($timestamp.ContentInfo.Content)
            foreach ($timestampSigner in $timestamp.SignerInfos) {
              $timestampDigests += [string]$timestampSigner.DigestAlgorithm.Value
              if ($null -ne $signature.TimeStamperCertificate) {
                $timestampCertificateMatches = [Convert]::ToBase64String($timestampSigner.Certificate.RawData) -ceq [Convert]::ToBase64String($signature.TimeStamperCertificate.RawData)
              }
            }
          }
        }
      }
      $result.timestampDigestAlgorithms = @($timestampDigests)
      $result.timestampInfo = @($timestampInfo)
      $result.timestampSignerCertificateMatches = $timestampCertificateMatches
      # Get-AuthenticodeSignature's Valid result applies WinVerifyTrust policy,
      # including its authenticated timestamp. Do not rebuild the signer chain
      # at today's date: that incorrectly rejects valid timestamped releases
      # after the original publisher certificate expires.
      $result.timestampTrusted = $null -ne $signature.TimeStamperCertificate -and $timestampDigests.Count -gt 0
    } finally { $reader.Dispose(); $stream.Dispose() }
  }
  $result | ConvertTo-Json -Depth 5 -Compress
} catch {
  [Console]::Error.WriteLine('Signature inspection failed: ' + $_.Exception.Message)
  exit 1
}
