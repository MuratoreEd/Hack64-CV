# Draws the app's icons: a block with a see-through wall standing on it.
#   assets\icon.ico      Hack64CV.exe
#   assets\icon-dev.ico  the everyday build, so the two can be told apart
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\makeIcon.ps1
#
# Keep this file ASCII (see run-exe.ps1).

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$assets = Join-Path (Split-Path $PSScriptRoot -Parent) 'assets'

function Get-Color([string]$hex, [int]$alpha = 255) {
  [Drawing.Color]::FromArgb($alpha, [Drawing.ColorTranslator]::FromHtml($hex))
}

function New-Picture([int]$size, [string]$wall) {
  $b = New-Object Drawing.Bitmap $size, $size
  $g = [Drawing.Graphics]::FromImage($b)
  $g.SmoothingMode = 'AntiAlias'
  $g.PixelOffsetMode = 'HighQuality'
  $s = $size / 64.0
  $poly = { param([double[]]$xy) ,(@(for ($i = 0; $i -lt $xy.Count; $i += 2) {
    New-Object Drawing.PointF ([single]($xy[$i] * $s)), ([single]($xy[$i + 1] * $s)) })) }
  $fill = { param($color, $xy) $br = New-Object Drawing.SolidBrush $color; $g.FillPolygon($br, [Drawing.PointF[]](& $poly $xy)); $br.Dispose() }

  # Plate.
  $r = 13 * $s; $m = 1 * $s; $w = $size - 2 * $m
  $path = New-Object Drawing.Drawing2D.GraphicsPath
  $path.AddArc($m, $m, 2 * $r, 2 * $r, 180, 90)
  $path.AddArc($m + $w - 2 * $r, $m, 2 * $r, 2 * $r, 270, 90)
  $path.AddArc($m + $w - 2 * $r, $m + $w - 2 * $r, 2 * $r, 2 * $r, 0, 90)
  $path.AddArc($m, $m + $w - 2 * $r, 2 * $r, 2 * $r, 90, 90)
  $path.CloseFigure()
  $bg = New-Object Drawing.SolidBrush (Get-Color '#1b2030')
  $g.FillPath($bg, $path)

  # Block: top, left, right.
  & $fill (Get-Color '#6fb0ff') @(32,29, 55,40.5, 32,52, 9,40.5)
  & $fill (Get-Color '#2f6fd6') @(9,40.5, 32,52, 32,59, 9,47.5)
  & $fill (Get-Color '#23539f') @(55,40.5, 32,52, 32,59, 55,47.5)

  # Wall, along the block's middle.
  $quad = @(20.5,46.2, 43.5,34.8, 43.5,7, 20.5,18.4)
  & $fill (Get-Color $wall 165) $quad
  $pen = New-Object Drawing.Pen (Get-Color $wall), ([single][Math]::Max(1.2, 2.6 * $s))
  $pen.LineJoin = 'Round'
  $g.DrawPolygon($pen, [Drawing.PointF[]](& $poly $quad))
  $g.Dispose()
  return $b
}

function Save-Icon([string]$file, [string]$wall) {
  $sizes = 256, 64, 48, 40, 32, 24, 20, 16
  $pngs = foreach ($n in $sizes) {
    $ms = New-Object IO.MemoryStream
    (New-Picture $n $wall).Save($ms, [Drawing.Imaging.ImageFormat]::Png)
    ,$ms.ToArray()
  }
  $out = New-Object IO.MemoryStream
  $w = New-Object IO.BinaryWriter $out
  $w.Write([uint16]0); $w.Write([uint16]1); $w.Write([uint16]$sizes.Count)
  $at = 6 + 16 * $sizes.Count
  for ($i = 0; $i -lt $sizes.Count; $i++) {
    $w.Write([byte]($sizes[$i] % 256)); $w.Write([byte]($sizes[$i] % 256))
    $w.Write([uint16]0); $w.Write([uint16]1); $w.Write([uint16]32)
    $w.Write([uint32]$pngs[$i].Length); $w.Write([uint32]$at)
    $at += $pngs[$i].Length
  }
  foreach ($p in $pngs) { $w.Write($p) }
  [IO.File]::WriteAllBytes($file, $out.ToArray())
  Write-Host "$file ($([int]($out.Length / 1024)) KB)"
}

Save-Icon (Join-Path $assets 'icon.ico') '#ff2d6f'
Save-Icon (Join-Path $assets 'icon-dev.ico') '#b8f03c'
