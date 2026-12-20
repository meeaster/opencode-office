import { createHash, randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { stat } from "./sync-tree.ts"

const powershell = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe"

function ps(script: string) {
  const encoded = Buffer.from(`$ErrorActionPreference = 'Stop'\n$ProgressPreference = 'SilentlyContinue'\n${script}`, "utf16le")
  const result = Bun.spawnSync([powershell, "-NoProfile", "-NonInteractive", "-OutputFormat", "Text",
    "-EncodedCommand", encoded.toString("base64")], { cwd: "/mnt/c", stdin: "ignore", stderr: "inherit" })
  if (!result.success) { throw new Error("Windows PowerShell failed") }
  return result.stdout.toString().trim()
}

function convert(flag: string, path: string) {
  const result = Bun.spawnSync(["/usr/bin/wslpath", flag, path])
  if (!result.success) { throw new Error("wslpath failed") }
  return result.stdout.toString().trimEnd()
}

export const host = {
  available: existsSync(powershell) && existsSync("/usr/bin/wslpath"),
  ps,
  root(local: boolean) {
    const name = local ? "LocalApplicationData" : "ApplicationData"
    const data = ps(`[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([Environment]::GetFolderPath('${name}')))`)
    return data && convert("-u", Buffer.from(data, "base64").toString())
  },
  locked(this: void, path: string) {
    const win = convert("-w", path).replaceAll("'", "''")
    return ps(`try { [IO.File]::Open('${win}', 'Open', 'ReadWrite', 'None').Dispose() }
      catch { 'held' }`) === "held"
  },
}

const digest = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex")

export function executable(owner: string, source: string, dest: string, upgrade: boolean, locked: typeof host.locked) {
  const marker = dest + ".office-owner"
  const exists = stat(dest)
  if ((exists && !exists.isFile()) || ((exists || stat(marker)) &&
    (!stat(marker)?.isFile() || readFileSync(marker, "utf8") !== owner))) {
    throw new Error(`Refusing to replace unmanaged executable: ${dest}`)
  }
  const selectedHash = digest(source)
  const reason = `Close ${dest} and retry office up --upgrade`
  let observed: string | null = null
  if (exists) {
    try { observed = digest(dest) }
    catch (error) {
      if (!locked(dest)) { throw error }
      return { state: "held", observed, reason }
    }
  }
  if (selectedHash === observed) { return { state: "current", observed } }
  const held = { state: "held", observed, reason }
  if (exists && locked(dest)) { return held }
  if (!upgrade) { return { state: exists ? "drift" : "missing", observed } }
  mkdirSync(dirname(dest), { recursive: true })
  const stage = dest + "." + randomUUID()
  try {
    writeFileSync(stage, readFileSync(source), { flag: "wx", mode: 0o755 })
    if (digest(stage) !== selectedHash) { throw new Error(`Staging failed: ${dest}`) }
    if (!stat(marker)) { writeFileSync(marker, owner, { flag: "wx" }) }
    try { renameSync(stage, dest) }
    catch (error) {
      if (exists && error instanceof Error && "code" in error &&
        ["EBUSY", "ETXTBSY", "EPERM", "EACCES"].includes(String(error.code))) { return held }
      throw error
    }
    if (digest(dest) !== selectedHash) { throw new Error(`Verification failed: ${dest}`) }
    return { state: "current", observed: selectedHash }
  } finally { rmSync(stage, { force: true }) }
}
