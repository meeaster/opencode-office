import { list, object, parse, string } from "./admission-json.ts"
import { createHash } from "node:crypto"
import { copyFileSync, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

export interface Artifact {
  source: "npm" | "cargo"
  name: string
  version: string
  integrity: string
  url: string
}
export interface Receipt extends Artifact {
  releaseDate: string
  sfw: string
  admitted: string
  verdict: "allowed"
}
export type Ledger = Record<string, Receipt>

export class TooYoung extends Error {
  static is(error: unknown): error is TooYoung {
    return error instanceof Error && error.constructor === TooYoung
  }

  constructor(readonly eligibleAt: string, hours: number) {
    super(`younger than ${hours} hours`)
  }
}

export function releaseTime(time: string) {
  const t = Date.parse(time)
  if (!Number.isFinite(t) || t <= 0 || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(time) ||
      new Date(t).toISOString().slice(0, 19) !== time.slice(0, 19)) { throw new Error("missing or invalid release time") }
  return t
}

// The publisher no longer serves the evidence a release was admitted with.
export class Withdrawn extends Error {
  static is(error: unknown): error is Withdrawn {
    return error instanceof Error && error.constructor === Withdrawn
  }
}

// Plain policy values always retain the third-party floor.
export type Age = number | { toolHours: number }

export function minimumHours(rule: Age) {
  const hours = typeof rule === "number" ? Math.max(72, rule) : rule.toolHours
  if (!Number.isSafeInteger(hours) || hours < 0) { throw new Error("invalid age floor") }
  return hours
}

export function age(time: string, rule: Age, now: number) {
  const hours = minimumHours(rule)
  const t = releaseTime(time)
  if (t > now) { throw new Error("future time") }
  const eligible = t + hours * 3_600_000
  if (!Number.isFinite(eligible) || !Number.isFinite(now)) { throw new Error("invalid release clock") }
  if (eligible > now) { throw new TooYoung(new Date(eligible).toISOString(), hours) }
}

export function artifact(source: Artifact["source"], name: string, version: string, integrity: string, url?: string): Artifact {
  if (!/^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(version)) { throw new Error(`invalid version: ${name}`) }
  const npm = source === "npm"
  if (npm ? !/^(?:@[\w.-]+\/)?[\w-][\w.-]*$/.test(name) || !/^sha512-[\w+/]{86}==$/.test(integrity)
    : source !== "cargo" || !/^[\w-]+$/.test(name) || !/^[0-9a-f]{64}$/.test(integrity)) {
    throw new Error(`invalid package or hash: ${name}`)
  }
  const expected = npm ? `https://registry.npmjs.org/${name}/-/${name.split("/").pop()}-${version}.tgz`
    : `https://static.crates.io/crates/${name}/${name}-${version}.crate`
  if (url !== undefined && url !== expected) { throw new Error(`unapproved artifact URL: ${name}`) }
  return { source, name, version, integrity, url: expected }
}

function parseArtifact(value: unknown) {
  const p = object(value)
  if (p.source !== "npm" && p.source !== "cargo") { throw new Error("unapproved package type") }
  return artifact(p.source, string(p.name), string(p.version), string(p.integrity), string(p.url))
}

export function parseLedger(text: string) {
  const ledger: Ledger = {}
  for (const [url, raw] of Object.entries(parse(text))) {
    if (url === "images") { continue }
    const r = object(raw)
    const pin = parseArtifact(raw)
    if (pin.url !== url || r.verdict !== "allowed") { throw new Error("invalid ledger entry") }
    ledger[url] = { ...pin, verdict: r.verdict, sfw: string(r.sfw), admitted: string(r.admitted), releaseDate: string(r.releaseDate) }
  }
  return ledger
}

// Only regular files inside the locked tree can contribute policy data.
export function policyPath(root: string, ...parts: Array<string>) {
  let path = root
  for (const part of parts) {
    path = join(path, part)
    const item = lstatSync(path, { throwIfNoEntry: false })
    if (item?.isSymbolicLink()) { throw new Error(`linked policy path: ${path}`) }
  }
  return path
}

export function inventory(root: string) {
  const set = new Map<string, Artifact>()
  function add(pin: Artifact) {
    if (set.has(pin.url) && set.get(pin.url)?.integrity !== pin.integrity) { throw new Error("conflicting lock integrity") }
    set.set(pin.url, pin)
  }
  const policy = policyPath(root, "nix", "policy")
  const packages = policyPath(policy, "packages.json")
  const locks = new Set(existsSync(policy) ? readdirSync(policy).filter(file => file.endsWith(".lock")) : [])
  if (existsSync(packages)) {
    const pins = parse(readFileSync(packages, "utf8"))
    for (const item of Object.values(pins)) {
      const pin = parseArtifact(item)
      add(pin)
      if (pin.source !== "cargo") { continue }
      locks.delete(pin.name + ".lock")
      const lock = object(Bun.TOML.parse(readFileSync(policyPath(policy, pin.name + ".lock"), "utf8")))
      for (const p of list(lock.package).map(object)) {
        if (!p.source && p.name === pin.name && p.version === pin.version) { continue }
        if (p.source !== "registry+https://github.com/rust-lang/crates.io-index") { throw new Error("unapproved crate") }
        add(artifact("cargo", string(p.name), string(p.version), string(p.checksum)))
      }
    }
  }
  if (locks.size) { throw new Error(`undeclared Cargo locks: ${[...locks].join(", ")}`) }
  const tools = policyPath(root, "nix", "modules", "tools")
  const folders = [policyPath(root, "nix", "modules", "desktop", "runtime")]
  if (existsSync(tools)) {
    for (const name of readdirSync(tools)) {
      const folder = policyPath(tools, name)
      if (lstatSync(folder).isDirectory()) { folders.push(folder) }
    }
  }
  for (const folder of folders) {
    const file = policyPath(folder, "package-lock.json")
    if (!existsSync(file)) { continue }
    const lock = parse(readFileSync(file, "utf8"))
    if (lock.lockfileVersion !== 3) { throw new Error("unsupported npm lock") }
    for (const [path, raw] of Object.entries(object(lock.packages))) {
      if (!path) { continue }
      const p = object(raw)
      if (!p.resolved) { throw new Error("missing npm URL") }
      add(artifact("npm", string(p.name ?? path.split("node_modules/").pop()), string(p.version), string(p.integrity), string(p.resolved)))
    }
  }
  return [...set.values()].sort((a, b) => a.url.localeCompare(b.url))
}

export function covered(pin: Artifact, ledger: Ledger, hours: Age, now: number) {
  const r = ledger[pin.url]
  if (!r || r.source !== pin.source || r.version !== pin.version || r.name !== pin.name ||
    r.integrity !== pin.integrity || r.url !== pin.url || r.sfw !== "1.16.0" || r.verdict !== "allowed") {
    throw new Error(`missing or mismatched ledger entry for ${pin.name}@${pin.version}`)
  }
  const time = Date.parse(r.admitted)
  if (!Number.isFinite(time) || time > now) { throw new Error("invalid admission timestamp") }
  // Stricter consumer waits apply at use; the receipt must still have been eligible when screened.
  age(r.releaseDate, { toolHours: Math.min(72, minimumHours(hours)) }, time)
  age(r.releaseDate, hours, now)
  return r
}

let token: string | undefined

function githubToken() {
  try {
    const gh = Bun.spawnSync(["gh", "auth", "token", "--hostname", "github.com"], {
      stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 5000,
    })
    return gh.success ? gh.stdout.toString().trim() : ""
  } catch {
    return ""
  }
}

const publisherUnavailable = Symbol("publisher unavailable")
const networkErrors = new Set([
  "ETIMEDOUT", "ECONNRESET", "ENOTFOUND", "EAI_AGAIN", "EAI_FAIL",
  "TimeoutError", "ConnectionClosed", "ConnectionReset", "DNSLookupFailed",
])

export function networkCode(error: unknown) {
  const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error
  if (cause instanceof Error) {
    return "code" in cause && typeof cause.code === "string" ? cause.code : cause.name
  }
}

export function retryReason(error: unknown) {
  if (error instanceof Error && publisherUnavailable in error) { return error.message }
  const code = networkCode(error)
  if (code && networkErrors.has(code)) { return "publisher metadata: " + code }
}

export async function fetchMetadata(url: string, method: "GET" | "HEAD" = "GET") {
  const auth = new URL(url).origin === "https://api.github.com" && (token ??= githubToken())
  const response = await fetch(url, {
    method,
    headers: auth ? { Authorization: `Bearer ${auth}` } : undefined,
    redirect: "error", signal: AbortSignal.timeout(30_000),
  })
  const exhausted = response.status === 403 && new URL(url).origin === "https://api.github.com" &&
    response.headers.get("x-ratelimit-remaining") === "0"
  if (exhausted || response.status === 429 || response.status >= 500) {
    throw Object.assign(new Error(`publisher metadata: HTTP ${response.status}`), {
      status: response.status, [publisherUnavailable]: true,
    })
  }
  return response
}

export async function metadata(url: string) {
  const res = await fetchMetadata(url)
  if (!res.ok) { throw new Error(`metadata HTTP ${res.status}: ${url}`) }
  return res.text()
}

export function npmDependencies(release: ReturnType<typeof object>, binding?: string) {
  const optional = object(release.optionalDependencies ?? {})
  const peers = object(release.peerDependencies ?? {})
  const meta = object(release.peerDependenciesMeta ?? {})
  if (Object.keys(object(release.dependencies ?? {})).length ||
      (binding ? optional[binding] !== release.version : Object.keys(optional).length) ||
      Object.keys(peers).some(key => !binding || object(meta[key] ?? {}).optional !== true)) {
    throw new Error("recipe requires a standalone npm archive; transitive dependencies need a screened lock")
  }
}

export async function publication(pin: Artifact, query = metadata, standalone = false, binding?: string) {
  const { name, version, integrity } = pin
  if (pin.source === "npm") {
    const data = parse(await query(`https://registry.npmjs.org/${name}`))
    const release = object(object(data.versions)[version])
    if (standalone && (data.name !== name || release.name !== name || release.version !== version)) {
      throw new Error("registry package mismatch")
    }
    if (standalone) { npmDependencies(release, binding) }
    const dist = object(release.dist)
    if (dist.integrity !== integrity || dist.tarball !== pin.url) { throw new Error(`registry mismatch: ${name}`) }
    return string(object(data.time)[version])
  }
  const id = name.toLowerCase()
  const prefix = id.length < 3 ? String(id.length) : id.length === 3 ? `3/${id[0]}` : `${id.slice(0, 2)}/${id.slice(2, 4)}`
  const text = await query(`https://index.crates.io/${prefix}/${id}`)
  const p = text.trim().split("\n").map(parse).find(p => p.vers === version)
  if (p?.cksum !== integrity || (standalone && (p.name !== name || p.yanked !== false))) { throw new Error(`registry mismatch: ${name}`) }
  return string(p.pubtime)
}

async function parallel<T>(items: Array<T>, fn: (item: T) => Promise<void>) {
  const pending = items.values()
  await Promise.all(Array.from({ length: 6 }, async () => {
    for (const item of pending) { await fn(item) }
  }))
}

export async function screen(pins: Array<Artifact>, bin: string, hours: Age, query = metadata, policyDir?: string,
  standalone?: { file: string; published: string; binding?: string; cargoLock?: string; graph?: boolean }) {
  const dates = new Map<string, string>()
  await parallel(pins, async pin => {
    const date = await publication(pin, query, !!standalone && !standalone.graph, standalone?.binding)
    if (standalone && date !== standalone.published) { throw new Error("registry publication mismatch") }
    age(date, hours, Date.now())
    dates.set(pin.url, date)
  })
  const dir = mkdtempSync(join(tmpdir(), "office-admit-"))
  const env = { HOME: dir, PATH: bin, CARGO_HOME: join(dir, "cargo"), npm_config_cache: join(dir, "npm"),
    npm_config_update_notifier: "false", CARGO_NET_RETRY: "0" }
  function run(...args: Array<string>) {
    const child = Bun.spawnSync([join(bin, "sfw"), ...args], { cwd: dir, env, stdin: "ignore", timeout: 180_000 })
    const text = child.stdout.toString() + child.stderr.toString()
    if (!child.success || /blocked|refused|unavailable|failed to|outage|warning:.*socket/i.test(text)) {
      throw new Error(`sfw refused or unavailable: ${args[1]} ${child.exitCode}: ${text.slice(-350)}`)
    }
    return text
  }
  const ledger: Ledger = {}
  function verify(pin: Artifact, path: string) {
    const bytes = readFileSync(path)
    const digest = pin.source === "npm" ? "sha512-" + createHash("sha512").update(bytes).digest("base64")
      : createHash("sha256").update(bytes).digest("hex")
    if (digest !== pin.integrity) { throw new Error(`corrupt archive: ${pin.name}`) }
    const releaseDate = dates.get(pin.url)
    if (!releaseDate) { throw new Error("missing publish time") }
    if (standalone) { copyFileSync(path, standalone.file) }
    ledger[pin.url] = { ...pin, releaseDate, sfw: "1.16.0", verdict: "allowed", admitted: new Date().toISOString() }
  }
  try {
    if (run("--version").trim() !== "Socket Firewall Free, version 1.16.0") { throw new Error("wrong sfw version") }
    const crates = pins.filter(p => p.source === "cargo")
    for (const pin of crates) {
      const lock = policyDir && join(policyDir, pin.name + ".lock")
      const expected = standalone?.cargoLock ?? (lock && existsSync(lock) ? readFileSync(lock, "utf8") : undefined)
      if (!expected) { continue }
      const out = run("--verbose", "cargo", "info", "--quiet", "--registry", "crates-io", `${pin.name}@${pin.version}`)
      if (!out.includes("Protected by Socket Firewall")) { throw new Error("missing sfw protection") }
      const folder = join(env.CARGO_HOME, "registry/cache")
      const registry = readdirSync(folder)[0]
      verify(pin, join(folder, registry, `${pin.name}-${pin.version}.crate`))
      const root = join(env.CARGO_HOME, "registry/src", registry, `${pin.name}-${pin.version}`)
      if (!readFileSync(join(root, "Cargo.lock")).equals(Buffer.from(expected))) { throw new Error("published Cargo.lock mismatch") }
      if (standalone?.cargoLock) { continue }
      const result = run("--verbose", "cargo", "fetch", "--locked", "--quiet", "--manifest-path", join(root, "Cargo.toml"))
      if (!result.includes("Protected by Socket Firewall")) { throw new Error("missing sfw protection") }
    }
    for (const pin of crates) {
      const folder = join(env.CARGO_HOME, "registry/cache")
      verify(pin, join(folder, readdirSync(folder)[0], `${pin.name}-${pin.version}.crate`))
    }
    const npm = pins.filter(p => p.source === "npm")
    for (let i = 0; i < npm.length; i += 32) {
      const batch = npm.slice(i, i + 32)
      const out = run("--verbose", "npm", "pack", "--ignore-scripts", "--silent", "--fetch-retries=0", ...batch.map(p => p.url))
      if (!out.includes("Protected by Socket Firewall")) { throw new Error("missing sfw protection") }
      for (const pin of batch) {
        verify(pin, join(dir, `${pin.name.replace(/^@/, "").replace("/", "-")}-${pin.version}.tgz`))
      }
    }
    return ledger
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
