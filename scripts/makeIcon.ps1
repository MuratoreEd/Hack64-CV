# Draws the app's icons: an eye with a wireframe cube in it.
#   assets\icon.ico      Scry64.exe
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

  # Eye: see-through, like the walls the app shows.
  $eye = New-Object Drawing.Drawing2D.GraphicsPath
  $pt = { param($x, $y) New-Object Drawing.PointF ([single]($x * $s)), ([single]($y * $s)) }
  $eye.AddBezier((& $pt 6 32), (& $pt 17 12), (& $pt 47 12), (& $pt 58 32))
  $eye.AddBezier((& $pt 58 32), (& $pt 47 52), (& $pt 17 52), (& $pt 6 32))
  $eye.CloseFigure()
  $br = New-Object Drawing.SolidBrush (Get-Color $wall 70)
  $g.FillPath($br, $eye)

  # Iris, with the cube where there is room for it.
  $circle = { param($color, $rx, $ry) $c = New-Object Drawing.SolidBrush $color
    $g.FillEllipse($c, [single]((32 - $rx) * $s), [single]((32 - $ry) * $s), [single](2 * $rx * $s), [single](2 * $ry * $s)); $c.Dispose() }
  & $circle (Get-Color '#2f6fd6') 13 13
  if ($size -ge 40) {
    $line = New-Object Drawing.Pen (Get-Color '#cfe4ff'), ([single][Math]::Max(1.2, 1.9 * $s))
    $line.LineJoin = 'Round'; $line.StartCap = 'Round'; $line.EndCap = 'Round'
    # A cube from its corner: outline, and the three edges that meet in front.
    $g.DrawPolygon($line, [Drawing.PointF[]]@(
      (& $pt 32 22.6), (& $pt 40.2 27.3), (& $pt 40.2 36.7), (& $pt 32 41.4), (& $pt 23.8 36.7), (& $pt 23.8 27.3)))
    $g.DrawLine($line, (& $pt 32 32), (& $pt 32 41.4))
    $g.DrawLine($line, (& $pt 32 32), (& $pt 40.2 27.3))
    $g.DrawLine($line, (& $pt 32 32), (& $pt 23.8 27.3))
  } else {
    & $circle (Get-Color '#cfe4ff') 5 5
  }
  $pen = New-Object Drawing.Pen (Get-Color $wall), ([single][Math]::Max(1.6, 3.4 * $s))
  $pen.LineJoin = 'Round'
  $g.DrawPath($pen, $eye)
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
