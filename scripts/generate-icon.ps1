$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$root = Split-Path -Parent $PSScriptRoot
$output = Join-Path $root 'assets/portscope.ico'
$sizes = @(16, 24, 32, 48, 64, 128, 256, 512, 1024)
$images = @()
foreach ($size in $sizes) {
  $bitmap = New-Object System.Drawing.Bitmap $size, $size
  $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
  $graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $graphics.ScaleTransform($size / 256.0, $size / 256.0)
  $path = New-Object System.Drawing.Drawing2D.GraphicsPath
  $path.AddArc(8, 8, 104, 104, 180, 90); $path.AddArc(144, 8, 104, 104, 270, 90)
  $path.AddArc(144, 144, 104, 104, 0, 90); $path.AddArc(8, 144, 104, 104, 90, 90); $path.CloseFigure()
  $brush = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(21, 91, 224))
  $graphics.FillPath($brush, $path)
  $pen = New-Object System.Drawing.Pen ([System.Drawing.Color]::White), 13
  $pen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round; $pen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round; $pen.LineJoin = [System.Drawing.Drawing2D.LineJoin]::Round
  $points = @([System.Drawing.Point]::new(33,132), [System.Drawing.Point]::new(68,132), [System.Drawing.Point]::new(84,91), [System.Drawing.Point]::new(111,172), [System.Drawing.Point]::new(137,75), [System.Drawing.Point]::new(163,151), [System.Drawing.Point]::new(178,113), [System.Drawing.Point]::new(193,132), [System.Drawing.Point]::new(223,132))
  $graphics.DrawLines($pen, $points)
  $stream = New-Object System.IO.MemoryStream
  $bitmap.Save($stream, [System.Drawing.Imaging.ImageFormat]::Png)
  $images += ,$stream.ToArray()
  $pngDir = Join-Path $root 'assets/icons'
  New-Item -ItemType Directory -Force $pngDir | Out-Null
  [System.IO.File]::WriteAllBytes((Join-Path $pngDir "$size.png"), $stream.ToArray())
  $linuxDir = Join-Path $root 'assets/linux-icons'
  New-Item -ItemType Directory -Force $linuxDir | Out-Null
  [System.IO.File]::WriteAllBytes((Join-Path $linuxDir "${size}x${size}.png"), $stream.ToArray())
  $stream.Dispose(); $pen.Dispose(); $brush.Dispose(); $path.Dispose(); $graphics.Dispose(); $bitmap.Dispose()
}
$stream = [System.IO.File]::Create($output)
$writer = New-Object System.IO.BinaryWriter $stream
$icoCount = 7
$writer.Write([UInt16]0); $writer.Write([UInt16]1); $writer.Write([UInt16]$icoCount)
$offset = 6 + 16 * $icoCount
for ($i = 0; $i -lt $icoCount; $i++) {
  $dimension = if ($sizes[$i] -eq 256) { 0 } else { $sizes[$i] }
  $writer.Write([byte]$dimension); $writer.Write([byte]$dimension); $writer.Write([byte]0); $writer.Write([byte]0)
  $writer.Write([UInt16]1); $writer.Write([UInt16]32); $writer.Write([UInt32]$images[$i].Length); $writer.Write([UInt32]$offset)
  $offset += $images[$i].Length
}
for ($i = 0; $i -lt $icoCount; $i++) { $writer.Write([byte[]]$images[$i]) }
$writer.Dispose(); $stream.Dispose()
$icns = New-Object System.IO.MemoryStream
$icnsWriter = New-Object System.IO.BinaryWriter $icns
function Write-BigEndian($writer, [int]$value) { $bytes = [BitConverter]::GetBytes([int]$value); [Array]::Reverse($bytes); $writer.Write($bytes) }
$icnsWriter.Write([Text.Encoding]::ASCII.GetBytes('icns'))
$chunks = @(@('icp4', 0), @('icp5', 2), @('icp6', 4), @('ic07', 5), @('ic08', 6), @('ic09', 7), @('ic10', 8))
$length = 8
foreach ($chunk in $chunks) { $length += 8 + $images[$chunk[1]].Length }
Write-BigEndian $icnsWriter $length
foreach ($chunk in $chunks) { $image = $images[$chunk[1]]; $icnsWriter.Write([Text.Encoding]::ASCII.GetBytes($chunk[0])); Write-BigEndian $icnsWriter ($image.Length + 8); $icnsWriter.Write([byte[]]$image) }
[System.IO.File]::WriteAllBytes((Join-Path $root 'assets/portscope.icns'), $icns.ToArray())
$icnsWriter.Dispose(); $icns.Dispose()
Write-Output "Generated $output"
