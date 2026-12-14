#!/usr/bin/env bash
# OpenCode's desktop app on Windows, from WSL.
#   windows-desktop.sh version   prints the installed version, or nothing when it isn't installed
#   windows-desktop.sh install   downloads OpenCode's own installer on Windows and runs it silently
# The app updates itself afterwards, so nothing here pins or upgrades a version.
set -euo pipefail

system=/mnt/c/Windows/System32
reg=$system/reg.exe
powershell=$system/WindowsPowerShell/v1.0/powershell.exe
# The uninstall entry the app's installer registers for the current Windows user.
key='HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\d074f30d-5f88-5885-b075-be1348cc7676'

if [ ! -e /proc/sys/fs/binfmt_misc/WSLInterop ] || [ ! -x "$reg" ] || [ ! -x "$powershell" ]; then
  echo "OpenCode's desktop app installs on Windows, and this isn't WSL with Windows interop and /mnt/c" >&2
  exit 127
fi

# Windows programs warn about a Linux working directory, so they run from a Windows one.
cd /mnt/c

version() {
  { "$reg" query "$key" /v DisplayVersion </dev/null 2>/dev/null || true; } | tr -d '\r' | awk '$1 == "DisplayVersion" { print $3 }'
}

# Errors leave as one plain line: PowerShell otherwise writes them to a pipe as CLIXML.
read -r -d '' installer <<'POWERSHELL' || true
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
  $name = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'opencode-desktop-win-arm64.exe' } else { 'opencode-desktop-win-x64.exe' }
  $url = "https://opencode.ai/update/api/latest/desktop/opencode/$name"
  $dir = Join-Path ([IO.Path]::GetTempPath()) ('opencode-desktop-' + [Guid]::NewGuid())
  New-Item -ItemType Directory -Path $dir | Out-Null
  try {
    $file = Join-Path $dir $name
    Invoke-WebRequest -UseBasicParsing -UserAgent 'office-opencode-package' -Uri $url -OutFile $file
    $signature = Get-AuthenticodeSignature -FilePath $file
    if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notlike '*Anomaly Innovations, Inc*') {
      throw "$url isn't an installer signed by Anomaly Innovations (signature: $($signature.Status))"
    }
    $code = (Start-Process -FilePath $file -ArgumentList '/S', '/currentuser' -Wait -PassThru).ExitCode
    if ($code -ne 0) { throw "its installer exited $code" }
  } finally {
    Remove-Item -Recurse -Force $dir -ErrorAction SilentlyContinue
  }
} catch {
  [Console]::Error.WriteLine("OpenCode's desktop app wasn't installed: " + $_.Exception.Message)
  exit 1
}
POWERSHELL

case "${1:-}" in
  version)
    version
    ;;
  install)
    "$powershell" -NoProfile -NonInteractive -OutputFormat Text \
      -EncodedCommand "$(printf '%s' "$installer" | iconv -f UTF-8 -t UTF-16LE | base64 -w0)" </dev/null
    installed=$(version)
    if [ -z "$installed" ]; then
      echo "OpenCode's installer finished, but Windows doesn't list the desktop app for this user" >&2
      exit 1
    fi
    echo "installed OpenCode's desktop app $installed on Windows"
    ;;
  *)
    echo "usage: windows-desktop.sh version|install" >&2
    exit 2
    ;;
esac