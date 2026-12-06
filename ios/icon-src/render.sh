#!/bin/bash
# Render icon.svg to the 1024 PNG (headless Chrome), strip alpha: ios/icon-src/render.sh
cd "$(dirname "$0")"
T=$(mktemp -d)
"/c/Program Files/Google/Chrome/Application/chrome.exe" --headless=new --disable-gpu --hide-scrollbars --force-device-scale-factor=1 --user-data-dir="$(cygpath -w "$T")" --window-size=1024,1024 --screenshot="$(cygpath -w "$PWD/raw.png")" "file:///$(cygpath -m "$PWD")/icon.svg" 2>&1 | grep written
powershell -NoProfile -Command "Add-Type -AssemblyName System.Drawing; \$s=[Drawing.Bitmap]::FromFile('$(cygpath -w "$PWD/raw.png")'); \$d=New-Object Drawing.Bitmap 1024,1024,([Drawing.Imaging.PixelFormat]::Format24bppRgb); \$g=[Drawing.Graphics]::FromImage(\$d); \$g.DrawImage(\$s,0,0,1024,1024); \$g.Dispose(); \$s.Dispose(); \$d.Save('$(cygpath -w "$PWD/../MyCommute/Assets.xcassets/AppIcon.appiconset/icon-1024.png")',[Drawing.Imaging.ImageFormat]::Png)"
rm -rf "$T" raw.png
