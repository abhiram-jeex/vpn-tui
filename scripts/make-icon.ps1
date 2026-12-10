#Requires -Version 5.1
<#
.SYNOPSIS
    Builds assets\icon.ico from assets\logo.png: 32-bit bitmap entries from 16 to 128 px,
    and a PNG entry at 256 px (the standard layout Windows and resource tools read).
    The logo is centred on a transparent square so it isn't stretched.
#>
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$root = Split-Path -Parent $PSScriptRoot
$src = Join-Path $root 'assets\logo.png'
$dst = Join-Path $root 'assets\icon.ico'
$sizes = 256, 128, 64, 48, 40, 32, 24, 20, 16

# A 32-bit DIB icon image: BITMAPINFOHEADER (height doubled), BGRA rows bottom-up, then an
# all-zero 1-bit AND mask (transparency comes from the alpha channel).
function ConvertTo-IconDib([System.Drawing.Bitmap]$Bitmap) {
    $n = $Bitmap.Width
    $rect = New-Object System.Drawing.Rectangle 0, 0, $n, $n
    $bd = $Bitmap.LockBits($rect, [System.Drawing.Imaging.ImageLockMode]::ReadOnly, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    try {
        $stride = $bd.Stride
        $pixels = New-Object byte[] ($stride * $n)
        [System.Runtime.InteropServices.Marshal]::Copy($bd.Scan0, $pixels, 0, $pixels.Length)
    } finally { $Bitmap.UnlockBits($bd) }
    $maskStride = [int]([Math]::Ceiling($n / 32) * 4)
    $ms = New-Object System.IO.MemoryStream
    $w = New-Object System.IO.BinaryWriter $ms
    $w.Write([UInt32]40); $w.Write([Int32]$n); $w.Write([Int32]($n * 2))
    $w.Write([UInt16]1); $w.Write([UInt16]32); $w.Write([UInt32]0)
    $w.Write([UInt32]($n * $n * 4 + $maskStride * $n))
    $w.Write([Int32]0); $w.Write([Int32]0); $w.Write([UInt32]0); $w.Write([UInt32]0)
    for ($row = $n - 1; $row -ge 0; $row--) { $w.Write($pixels, $row * $stride, $n * 4) }
    $w.Write((New-Object byte[] ($maskStride * $n)))
    $w.Flush()
    return , $ms.ToArray()
}

$logo = New-Object System.Drawing.Bitmap $src
try {
    $pngs = foreach ($size in $sizes) {
        $bmp = New-Object System.Drawing.Bitmap $size, $size, ([System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
        $g = [System.Drawing.Graphics]::FromImage($bmp)
        try {
            $g.Clear([System.Drawing.Color]::Transparent)
            $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
            $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
            $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
            $g.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
            # Fit the logo in the square with a small margin, keeping its aspect ratio.
            $margin = [Math]::Max(0, [Math]::Floor($size / 32))
            $box = $size - 2 * $margin
            $scale = [Math]::Min($box / $logo.Width, $box / $logo.Height)
            $w = [int][Math]::Round($logo.Width * $scale)
            $h = [int][Math]::Round($logo.Height * $scale)
            $x = [int][Math]::Floor(($size - $w) / 2)
            $y = [int][Math]::Floor(($size - $h) / 2)
            $attr = New-Object System.Drawing.Imaging.ImageAttributes
            $attr.SetWrapMode([System.Drawing.Drawing2D.WrapMode]::TileFlipXY)   # no dark fringe at the edges
            $dest = New-Object System.Drawing.Rectangle $x, $y, $w, $h
            $g.DrawImage($logo, $dest, 0, 0, $logo.Width, $logo.Height, [System.Drawing.GraphicsUnit]::Pixel, $attr)
        } finally { $g.Dispose() }
        if ($size -ge 256) {
            $ms = New-Object System.IO.MemoryStream
            $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
            $data = $ms.ToArray()
        } else {
            $data = ConvertTo-IconDib $bmp
        }
        $bmp.Dispose()
        , @($size, $data)
    }
} finally { $logo.Dispose() }

# ICO container: ICONDIR, one ICONDIRENTRY per image, then the image data.
$out = New-Object System.IO.MemoryStream
$bw = New-Object System.IO.BinaryWriter $out
$bw.Write([UInt16]0); $bw.Write([UInt16]1); $bw.Write([UInt16]$pngs.Count)
$offset = 6 + 16 * $pngs.Count
foreach ($p in $pngs) {
    $size = $p[0]; $data = $p[1]
    $dim = if ($size -ge 256) { 0 } else { $size }
    $bw.Write([byte]$dim); $bw.Write([byte]$dim); $bw.Write([byte]0); $bw.Write([byte]0)
    $bw.Write([UInt16]1); $bw.Write([UInt16]32)
    $bw.Write([UInt32]$data.Length); $bw.Write([UInt32]$offset)
    $offset += $data.Length
}
foreach ($p in $pngs) { $bw.Write([byte[]]$p[1]) }
$bw.Flush()
[System.IO.File]::WriteAllBytes($dst, $out.ToArray())
Write-Host "Wrote $dst ($($pngs.Count) sizes, $($out.Length) bytes)"

