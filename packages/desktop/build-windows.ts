import type { OfficeInfo } from "@office/core/sdk";

export const powershell = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";
export const target = "x86_64-pc-windows-msvc";

export function windowsCommand(office: OfficeInfo, action: "install" | "open" | "uninstall", data: string) {
  const owner = new Bun.CryptoHasher("sha256").update(office.dir).update("\0").update(data).digest("hex");
  const title = `Office Desktop - ${office.name} - ${owner.slice(0, 10)}`;
  const args = Buffer.from(JSON.stringify({ owner, title, action, data })).toString("base64");

  return String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$task = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${args}')) | ConvertFrom-Json
$dir = Join-Path $env:LOCALAPPDATA ('Programs\' + $task.title)
$exe = Join-Path $dir 'office-desktop.exe'
$config = Join-Path $dir 'connection.json'
$marker = Join-Path $dir '.office-desktop'
$installed = Test-Path -LiteralPath $dir
if ($installed -and (![IO.File]::Exists($marker) -or [IO.File]::ReadAllText($marker) -cne $task.owner)) {
    throw "Not an installation owned by this office: $dir"
}
if ($task.action -eq 'open') {
    if (!$installed) { throw 'Run office desktop build first' }
    Start-Process -FilePath $exe -WorkingDirectory $dir
    return
}
$shell = New-Object -ComObject WScript.Shell
$programs = [Environment]::GetFolderPath('Programs')
$link = Join-Path $programs 'Office Desktop.lnk'
$qualified = Join-Path $programs ($task.title + '.lnk')
if ((Test-Path -LiteralPath $qualified) -or ((Test-Path -LiteralPath $link) -and $shell.CreateShortcut($link).TargetPath -ne $exe)) {
    $link = $qualified
}
$shortcut = $shell.CreateShortcut($link)
$linked = Test-Path -LiteralPath $link
if ($linked -and (!$installed -or $shortcut.TargetPath -ne $exe)) {
    throw "Not a shortcut owned by this office: $link"
}
if ($task.action -eq 'uninstall') {
    if ($installed) {
        [IO.File]::Delete($exe)
        [IO.File]::Delete($config)
        if ($linked) { [IO.File]::Delete($link) }
        if ([IO.Directory]::GetFileSystemEntries($dir).Length -eq 1) {
            [IO.File]::Delete($marker)
            [IO.Directory]::Delete($dir)
        }
    }
    return
}
if (!$installed) {
    $null = [IO.Directory]::CreateDirectory($dir)
    [IO.File]::WriteAllText($marker, $task.owner)
}
$source = Join-Path $task.data ('target\' + '${target}' + '\debug\office-desktop.exe')
[IO.File]::Copy((Join-Path $task.data 'connection.json'), $config, $true)
if (![IO.File]::Exists($exe)) {
    [IO.File]::Copy($source, $exe)
} elseif ((Get-FileHash -LiteralPath $source).Hash -ne (Get-FileHash -LiteralPath $exe).Hash) {
    $stage = Join-Path $dir ([IO.Path]::GetRandomFileName())
    try {
        [IO.File]::Copy($source, $stage)
        $windows = @(Get-Process -Name office-desktop -ErrorAction SilentlyContinue |
            Where-Object { $_.Path -eq $exe -and $_.MainWindowHandle -ne 0 })
        foreach ($window in $windows) {
            if (!$window.CloseMainWindow() -or !$window.WaitForExit(10000)) {
                throw "Could not close $exe. Close the window and rebuild."
            }
        }
        [IO.File]::Replace($stage, $exe, "$stage.bak")
        [IO.File]::Delete("$stage.bak")
        if ($windows.Count) {
            Start-Process -FilePath $exe -WorkingDirectory $dir
        }
    } finally {
        [IO.File]::Delete($stage)
    }
}
if (!$linked) {
    $shortcut.TargetPath = $exe
    $shortcut.WorkingDirectory = $dir
    $shortcut.Save()
}
Write-Output $exe
`;
}
