import { createHash } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { object, parse, string } from "./admission-json.ts"

const root = "https://repo.radeon.com/rocm/apt/"
const officialKeyUrl = "https://repo.radeon.com/rocm/rocm.gpg.key"
const index = "main/binary-amd64/Packages"

async function request(url: string, method: "HEAD" | "GET") {
  const response = await fetch(url, { method, redirect: "error", signal: AbortSignal.timeout(30_000) })
  if (response.status !== 200 || response.redirected || response.url !== url) {
    throw new Error("AMD endpoint mismatch")
  }
  return response
}

async function bytes(url: string) {
  return Buffer.from(await (await request(url, "GET")).arrayBuffer())
}

// Only parse plaintext emitted by GnuPG for this signature. Never extract
// fields from the unverified envelope, or use the user's keyring.
function authenticate(key: Buffer, envelope: Buffer, fingerprint: string) {
  const home = mkdtempSync(join(tmpdir(), "office-amd-"))
  try {
    const gpg = (...args: Array<string>) => {
      const result = Bun.spawnSync([join(import.meta.dir, "../gnupg/bin/gpg"),
        "--no-options", "--homedir", home, "--batch", "--no-autostart", "--no-auto-key-retrieve",
        "--status-fd", "1", ...args], { cwd: home, timeout: 30_000 })
      if (!result.success) { throw new Error("AMD OpenPGP verification failed") }
      return result.stdout.toString().trim().split("\n").map(line => line.split(" "))
    }
    writeFileSync(join(home, "key.asc"), key)
    writeFileSync(join(home, "InRelease"), envelope)
    const imported = gpg("--import", "key.asc").filter(row => row[1] === "IMPORT_OK")
    if (imported.length !== 1 || imported[0][3] !== fingerprint) {
      throw new Error("AMD signing key mismatch")
    }
    const status = gpg("--output", "Release", "--decrypt", "InRelease")
    const valid = status.filter(row => row[1] === "VALIDSIG")
    if (status.filter(row => row[1] === "NEWSIG").length !== 1 ||
        status.filter(row => row[1] === "PLAINTEXT").length !== 1 ||
        !status.some(row => row[1] === "GOODSIG") || valid.length !== 1 ||
        valid[0][2] !== fingerprint || valid[0][11] !== fingerprint ||
        !["8", "9", "10"].includes(valid[0][9]) || valid[0][10] !== "01") {
      throw new Error("AMD signing key or signature mismatch")
    }
    return readFileSync(join(home, "Release"), "utf8")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

function fields(paragraph: string) {
  const values = new Map<string, string>()
  let name = ""
  for (const line of paragraph.split("\n")) {
    if (/^[ \t]/.test(line) && name) {
      values.set(name, values.get(name) + "\n" + line.trim())
      continue
    }
    const match = /^([A-Za-z0-9-]+):[ \t]*(.*)$/.exec(line)
    if (!match || values.has(match[1].toLowerCase())) { throw new Error("invalid or duplicate AMD field") }
    name = match[1].toLowerCase()
    values.set(name, match[2])
  }
  return values
}

async function snapshot(base: string, suite: string, origin: string, version: string, fingerprint: string) {
  const dist = `${base}dists/${suite}/`
  const key = await bytes(officialKeyUrl)
  const release = fields(authenticate(key, await bytes(dist + "InRelease"), fingerprint).trimEnd())
  if (release.get("origin") !== origin || release.get("suite") !== suite || release.get("codename") !== suite ||
      release.get("version") !== version || release.get("architectures") !== "amd64" ||
      !release.get("components")?.split(" ").includes("main")) {
    throw new Error("AMD release identity mismatch")
  }
  const entries = release.get("sha256")?.split("\n").map(line => line.split(/\s+/)).filter(row => row.at(-1) === index)
  if (entries?.length !== 1 || entries[0].length !== 3) { throw new Error("missing or ambiguous AMD index") }
  const data = await bytes(dist + index)
  if (entries[0][1] !== String(data.length) || entries[0][0] !== createHash("sha256").update(data).digest("hex")) {
    throw new Error("AMD index hash or size mismatch")
  }
  const rows = new TextDecoder("utf-8", { fatal: true }).decode(data).trimEnd().split(/\n\n+/).map(fields)
  return { rows, date: release.get("date") }
}

// One policy command per helper process. Cache even failure, never an age.
let packages: ReturnType<typeof snapshot> | undefined

export function amdObserver(url: string, hex: string) {
  const file = join(import.meta.dir, "../policy/amd.json")
  if (!existsSync(file)) { throw new Error("declared-unverified: AMD signing key policy unavailable") }
  const policy = parse(readFileSync(file, "utf8"))
  if (policy.officialKeyUrl !== officialKeyUrl) { throw new Error("declared-unverified: unapproved AMD key source") }
  const fingerprint = string(policy.fingerprint)
  const version = string(policy.version)
  const suite = string(policy.suite)
  const origin = string(policy.origin)
  if (!/^[A-F0-9]{40}$/.test(fingerprint) || !/^\d+\.\d+\.\d+$/.test(version) ||
      !/^[a-z]+$/.test(suite) || origin !== "repo.radeon.com") { throw new Error("invalid AMD policy") }
  const base = root + version + "/"
  const filename = url.slice(base.length)
  const name = filename.split("/")[3]
  const pin = object(object(policy.packages)[name])
  const size = string(pin.size)
  if (url !== base + `pool/main/${name[0]}/${name}/${name}_${string(pin.version)}_amd64.deb` ||
      !/^[1-9]\d*$/.test(size) || !/^[a-f0-9]{64}$/.test(hex)) { throw new Error("invalid AMD pin") }
  return Object.assign(async () => {
    const { rows, date } = await (packages ??= snapshot(base, suite, origin, version, fingerprint))
    const matches = rows.filter(r => r.get("filename") === filename || r.get("package") === name)
    const row = matches[0]
    if (matches.length !== 1 || row.get("package") !== name || row.get("version") !== pin.version ||
        row.get("architecture") !== "amd64" || row.get("filename") !== filename ||
        row.get("size") !== size || row.get("sha256") !== hex) {
      throw new Error("AMD package stanza mismatch")
    }
    const response = await request(url, "HEAD")
    if (response.headers.get("content-length") !== size) { throw new Error("AMD artifact size mismatch") }
    return date?.replace(/ UTC$/, " GMT")
  }, { metadata: base + "dists/" + suite + "/InRelease" })
}
