# Image perceptual hash (dHash 64-bit) - 2026-11-04
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File imghash.ps1 "file1" "file2" ...
# Output per line: <path>\t<16 hex chars>\t<WxH>   (or \tmissing / \terror:...)
# Pure ASCII on purpose: Windows PowerShell 5.1 reads .ps1 as ANSI, so non-ASCII comments break parsing.
$ErrorActionPreference = 'Continue'
Add-Type -AssemblyName System.Drawing | Out-Null

foreach ($p in $args) {
  try {
    if (-not (Test-Path -LiteralPath $p)) { Write-Output ($p + "`t`tmissing"); continue }
    $img = [System.Drawing.Image]::FromFile($p)
    $w = $img.Width; $h = $img.Height
    $bmp = New-Object System.Drawing.Bitmap 9, 8
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.DrawImage($img, 0, 0, 9, 8)
    $g.Dispose()

    $gray = New-Object 'int[]' 72
    for ($y = 0; $y -lt 8; $y++) {
      for ($x = 0; $x -lt 9; $x++) {
        $c = $bmp.GetPixel($x, $y)
        $gray[($y * 9 + $x)] = [int](0.299 * $c.R + 0.587 * $c.G + 0.114 * $c.B)
      }
    }
    $bits = ''
    for ($y = 0; $y -lt 8; $y++) {
      for ($x = 0; $x -lt 8; $x++) {
        if ($gray[($y * 9 + $x)] -gt $gray[($y * 9 + $x + 1)]) { $bits += '1' } else { $bits += '0' }
      }
    }
    $hex = ''
    for ($i = 0; $i -lt 64; $i += 4) {
      $nib = [Convert]::ToInt32($bits.Substring($i, 4), 2)
      $hex += $nib.ToString('x')
    }
    $bmp.Dispose(); $img.Dispose()
    Write-Output ($p + "`t" + $hex + "`t" + $w + "x" + $h)
  } catch {
    Write-Output ($p + "`terror:" + $_.Exception.Message.Replace("`n", ' '))
  }
}
