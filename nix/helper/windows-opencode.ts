import { list, object, parse, string } from "./admission-json.ts"
import type { Age } from "./admission-packages.ts"
import { age, metadata } from "./admission-packages.ts"

export interface Policy {
  minimumReleaseAgeHours: number
  sources: { releases: Array<string> }
}

const registry = String.raw`HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall`
const probe = `
foreach ($id in @('ai.opencode.desktop', 'd074f30d-5f88-5885-b075-be1348cc7676')) {
  $key = Join-Path '${registry}' $id
  if (Test-Path -LiteralPath $key) {
    (Get-ItemProperty -LiteralPath $key -Name DisplayVersion).DisplayVersion
    break
  }
}`
const busy = `
if (Get-Process -Name 'opencode-desktop','OpenCode' -ErrorAction SilentlyContinue) { 'held'; return }
foreach ($exe in @('opencode-desktop.exe','OpenCode.exe')) {
  $path = Join-Path $env:LOCALAPPDATA "Programs\\OpenCode\\$exe"
  if (Test-Path -LiteralPath $path) {
    try { [IO.File]::Open($path, 'Open', 'ReadWrite', 'None').Dispose() }
    catch { 'held'; return }
  }
}`

export async function desktop(policy: Policy, source: string, version: string, upgrade: boolean,
  ps: (script: string) => string, query = metadata, minimum: Age = policy.minimumReleaseAgeHours) {
  let observed: string | null
  try { observed = ps(probe) || null }
  catch { return { state: "unavailable", reason: "Cannot read the Windows uninstall registry" } }
  if (observed === version) { return { state: "current", observed } }
  const held = { state: "held", observed, reason: "Close OpenCode Desktop and retry office up --upgrade" }
  if (ps(busy) === "held") { return held }
  if (!upgrade) { return { state: observed ? "drift" : "missing", observed } }
  const arch = ps(`switch ($env:PROCESSOR_ARCHITECTURE) { 'AMD64' { 'x64' } 'ARM64' { 'arm64' } }`)
  if (arch !== "x64" && arch !== "arm64") { throw new Error("cannot determine Windows architecture") }
  if (!/^\d+\.\d+\.\d+$/.test(version)) { throw new Error("expected a stable OpenCode version") }
  const name = `opencode-desktop-win-${arch}.exe`
  const url = `${source}/v${version}/${name}`
  if (!policy.sources.releases.some(prefix => url.startsWith(prefix))) { throw new Error("unapproved OpenCode release source") }
  const release = parse(await query(`https://api.github.com/repos/anomalyco/opencode/releases/tags/v${version}`))
  const asset = list(release.assets).map(object).find(a => a.name === name && a.browser_download_url === url)
  const hash = asset && /^sha256:([a-f0-9]{64})$/.exec(string(asset.digest))?.[1]
  if (!asset || !hash || release.tag_name !== `v${version}` || release.draft !== false || release.prerelease !== false) {
    throw new Error("OpenCode Windows installer metadata mismatch")
  }
  const now = Date.now()
  age(string(release.published_at), minimum, now)
  age(string(asset.created_at), minimum, now)
  const result = ps(`
$dir = Join-Path ([IO.Path]::GetTempPath()) ('opencode-desktop-' + [Guid]::NewGuid())
New-Item -ItemType Directory -Path $dir | Out-Null
try {
  $file = Join-Path $dir '${name}'
  Invoke-WebRequest -UseBasicParsing -Uri '${url}' -OutFile $file
  if ((Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash -ne '${hash}') { throw 'installer SHA-256 mismatch' }
  $signature = Get-AuthenticodeSignature -FilePath $file
  if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.GetNameInfo('SimpleName', $false) -notin @('Anomaly Innovations, Inc', 'Anomaly Innovations, Inc.', 'Anomaly Innovations, Inc https://anoma.ly/')) {
    throw 'invalid OpenCode installer signature or publisher'
  }
  ${busy}
  $code = (Start-Process -FilePath $file -ArgumentList '/S', '/currentuser' -Wait -PassThru).ExitCode
  if ($code -ne 0) { throw "OpenCode installer exited $code" }
} finally {
  Remove-Item -Recurse -Force $dir
}`)
  if (result === "held") { return held }
  if (ps(probe) !== version) { throw new Error(`Windows did not register OpenCode Desktop ${version}`) }
  return { state: "current", observed: version }
}
