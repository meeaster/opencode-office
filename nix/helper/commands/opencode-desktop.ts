import type { DesktopPlugins } from "../desktop-plugins.ts"
import { syncPlugins } from "../desktop-plugins.ts"
import { list, object, parse, string } from "../admission-json.ts"
import { age, metadata } from "../admission-packages.ts"

interface Office {
  name: string
  desktopPlugins?: DesktopPlugins
  windowsDesktop?: boolean
  tools: { opencode: { version: string } }
  policy: { minimumReleaseAgeHours: number; sources: { releases: Array<string> } }
}

const registry = String.raw`HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\d074f30d-5f88-5885-b075-be1348cc7676`
const probe = `
if (Test-Path -LiteralPath '${registry}') {
  (Get-ItemProperty -LiteralPath '${registry}' -Name DisplayVersion).DisplayVersion
} else {
  switch ($env:PROCESSOR_ARCHITECTURE) {
    'AMD64' { 'x64' }
    'ARM64' { 'arm64' }
    default { throw 'unsupported Windows architecture' }
  }
}`

function powershell(script: string) {
  const encoded = Buffer.from(`$ErrorActionPreference = 'Stop'\n$ProgressPreference = 'SilentlyContinue'\n${script}`, "utf16le")
  const result = Bun.spawnSync(["/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe",
    "-NoProfile", "-NonInteractive", "-OutputFormat", "Text", "-EncodedCommand", encoded.toString("base64")],
  { cwd: "/mnt/c", stdin: "ignore", stderr: "inherit" })
  if (!result.success) { throw new Error("OpenCode Windows Desktop requires working WSL interop and Windows PowerShell") }
  return result.stdout.toString().trim()
}

export default async function ensure(m: Office, args: Array<string>, ps = powershell, query = metadata) {
  if (args.length === 1 && args[0] === "sync-plugins" && m.desktopPlugins) {
    syncPlugins(m.name, m.desktopPlugins, ps)
    return
  }
  if (args.length || !m.windowsDesktop) { throw new Error("enable office.opencode.windowsDesktop and run office opencode-desktop") }
  if (m.desktopPlugins) { syncPlugins(m.name, m.desktopPlugins, ps) }
  const arch = ps(probe)
  if (/^\d+\.\d+\.\d+/.test(arch)) { return }
  if (arch !== "x64" && arch !== "arm64") { throw new Error("cannot determine OpenCode Windows Desktop installation") }
  const { version } = m.tools.opencode
  if (!/^\d+\.\d+\.\d+$/.test(version)) { throw new Error("expected a stable OpenCode version") }
  const name = `opencode-desktop-win-${arch}.exe`
  const url = `https://github.com/anomalyco/opencode/releases/download/v${version}/${name}`
  if (!m.policy.sources.releases.some(prefix => url.startsWith(prefix))) { throw new Error("unapproved OpenCode release source") }
  const release = parse(await query(`https://api.github.com/repos/anomalyco/opencode/releases/tags/v${version}`))
  const asset = list(release.assets).map(object).find(a => a.name === name && a.browser_download_url === url)
  const hash = asset && /^sha256:([a-f0-9]{64})$/.exec(string(asset.digest))?.[1]
  if (!asset || !hash || release.tag_name !== `v${version}` || release.draft !== false || release.prerelease !== false) {
    throw new Error("OpenCode Windows installer metadata mismatch")
  }
  const now = Date.now()
  age(string(release.published_at), m.policy.minimumReleaseAgeHours, now)
  age(string(asset.created_at), m.policy.minimumReleaseAgeHours, now)
  ps(`
$dir = Join-Path ([IO.Path]::GetTempPath()) ('opencode-desktop-' + [Guid]::NewGuid())
New-Item -ItemType Directory -Path $dir | Out-Null
try {
  $file = Join-Path $dir '${name}'
  Invoke-WebRequest -UseBasicParsing -Uri '${url}' -OutFile $file
  if ((Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash -ne '${hash}') { throw 'installer SHA-256 mismatch' }
  $signature = Get-AuthenticodeSignature -FilePath $file
  if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.GetNameInfo('SimpleName', $false) -notin @('Anomaly Innovations, Inc', 'Anomaly Innovations, Inc.')) {
    throw 'invalid OpenCode installer signature or publisher'
  }
  $code = (Start-Process -FilePath $file -ArgumentList '/S', '/currentuser' -Wait -PassThru).ExitCode
  if ($code -ne 0) { throw "OpenCode installer exited $code" }
} finally {
  Remove-Item -Recurse -Force $dir
}`)
  if (ps(probe) !== version) { throw new Error(`Windows did not register OpenCode Desktop ${version}`) }
  process.stdout.write(`Installed OpenCode Desktop ${version} on Windows\n`)
}
