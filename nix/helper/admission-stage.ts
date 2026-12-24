import { verifyAwsZip } from "./admission-aws.ts"
import { createHash } from "node:crypto"
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { list, object, parse, string } from "./admission-json.ts"
import { age, artifact, covered, parseLedger, policyPath, publication, retryReason, screen } from "./admission-packages.ts"
import { twgChecksum } from "./distributions.ts"
import type { Age } from "./admission-packages.ts"
import type { Request } from "./admission-profile.ts"
import { atomic } from "./commands/secrets.ts"
import { rustURL } from "./update-rust.ts"
import { wranglerRequests } from "./wrangler.ts"

// Never open an absolute path supplied by a profile. Resolve within the
// screened checkout and bind the bytes back to the restricted evaluation.
export function selectedLock(root: string, value: unknown) {
  const lock = object(value)
  const relative = string(lock.path).match(/^\/nix\/store\/[a-z0-9]{32}-[^/]+\/(.+)$/)?.[1]
  const parts = relative?.split("/")
  if (!parts || parts.some(part => !part || part === "." || part === "..")) {
    throw new Error("office.toolsLock must be a file within the consumer flake")
  }
  const file = policyPath(root, ...parts)
  if (!lstatSync(file).isFile()) { throw new Error("office.toolsLock must be a regular file") }
  const bytes = readFileSync(file)
  if (createHash("sha256").update(bytes).digest("hex") !== lock.hash) {
    throw new Error("office.toolsLock differs from evaluated file")
  }
  return parse(bytes.toString())
}

export function lockedRequest(lock: ReturnType<typeof object>, id: string, recipes: ReturnType<typeof object>, system: string,
  provenance: ReturnType<typeof object>): Request {
  if (lock.version !== 1 || !Object.hasOwn(recipes, id)) { throw new Error(`unapproved recipe: ${id}`) }
  const recipe = object(recipes[id])
  const pin = object(object(lock.tools)[id])
  const version = string(pin.version)
  const target = object(object(pin.systems)[system])
  const hash = string(target.hash)
  const url = string(target.url)
  const asset = string(object(object(recipe.systems)[system]).asset).replaceAll("{version}", version)
  const format = id === "imagemagick" ? /^\d+\.\d+\.\d+-\d+$/ : /^\d+\.\d+\.\d+$/
  const cargo = recipe.kind === "cargo"
  const integrity = cargo ? Buffer.from(hash.slice(7), "base64").toString("hex") : hash
  if (recipe.id !== id || !format.test(version) || provenance.version !== version ||
      provenance.releaseDate !== pin.published || provenance.url !== url || provenance.hash !== integrity ||
      (provenance.dependencies && !recipe.binding && !["cargo-xwin", "baku", "rust", "wrangler"].includes(id)) ||
      (provenance.artifacts && !cargo)) { throw new Error("lock/recipe provenance mismatch") }
  const request: Request = { hash, url, recipe, pin: { version, published: pin.published, systems: { [system]: target } } }
  if (recipe.kind === "rust") {
    const platform = object(object(recipe.systems)[system])
    const templates = [string(platform.asset), ...list(platform.components).map(string)]
    const files = [target, ...list(target.components).map(object)]
    const pins = [provenance, ...list(provenance.dependencies).map(object)]
    const published = string(pin.published)
    if (templates.length !== files.length || files.length !== pins.length ||
        !/^\d{4}-\d\d-\d\dT23:59:59Z$/.test(published)) { throw new Error("invalid Rust component set") }
    const parts = templates.map((template, i) => {
      const url = rustURL(template, published.slice(0, 10), version)
      const hash = string(files[i].hash)
      const p = pins[i]
      if (p.version !== version || p.source !== "upstream-release" || p.url !== url || files[i].url !== url ||
          p.hash !== hash || !/^sha256-[A-Za-z0-9+/]{43}=$/.test(hash) || p.releaseDate !== published ||
          p.artifacts || (i && p.dependencies)) { throw new Error("Rust component mismatch") }
      return { url, hash, recipe: { ...recipe, kind: "distribution", systems: { [system]: { asset: url } } },
        pin: { version, published, systems: { [system]: { url, hash } } } }
    })
    return { ...parts[0], dependencies: parts.slice(1) }
  } else if (recipe.kind === "aws") {
    if (id !== "aws-cli" || system !== "x86_64-linux" || provenance.source !== "upstream-release" || url !== asset ||
        !/^sha256-[A-Za-z0-9+/]{43}=$/.test(hash) || !/^[A-Za-z0-9+/]+=*$/.test(string(target.signature))) {
      throw new Error("unapproved AWS CLI archive")
    }
  } else if (cargo) {
    if (id !== "cargo-fframes" || provenance.source !== "cargo" || url !== asset || !/^sha256-[A-Za-z0-9+/]{43}=$/.test(hash)) {
      throw new Error("unapproved crate")
    }
    artifact("cargo", id, version, integrity, url)
    const packages = list(object(Bun.TOML.parse(string(recipe.lock))).package).map(object)
    const urls = packages.filter(p => p.source).map(p =>
      artifact("cargo", string(p.name), string(p.version), string(p.checksum)).url)
    if (JSON.stringify(urls) !== JSON.stringify(list(provenance.artifacts))) { throw new Error("unreviewed Cargo dependencies") }
  } else if (recipe.kind === "npm") {
    if (provenance.source !== "npm" || asset !== recipe.feed) { throw new Error("unapproved npm publisher") }
    artifact("npm", asset, version, hash, url)
    if (id === "twg" && (!/^[a-f0-9]{64}$/.test(string(target.executableHash)) ||
        provenance.executableHash !== target.executableHash)) { throw new Error("TWG executable checksum mismatch") }
    if (id === "wrangler") {
      request.dependencies = wranglerRequests(target, provenance, system)
    } else if (recipe.binding) {
      const feed = string(recipe.binding)
      const binding = object(target.binding)
      const deps = list(provenance.dependencies)
      const child = object(deps[0])
      const url = string(binding.url)
      const hash = string(binding.hash)
      const published = string(binding.published)
      if (deps.length !== 1 || child.source !== "npm" || child.version !== version || child.releaseDate !== published ||
          child.url !== url || child.hash !== hash || child.dependencies || child.artifacts) { throw new Error("npm binding mismatch") }
      artifact("npm", feed, version, hash, url)
      request.dependencies = [{
        url, hash, recipe: { ...recipe, id: id + "-binding", feed, binding: null, systems: { [system]: { asset: feed } } },
        pin: { version, published, systems: { [system]: { url, hash } } },
      }]
    }
  } else if (recipe.kind === "distribution") {
    if (provenance.source !== "upstream-release" || !/^sha256-[A-Za-z0-9+/]{43}=$/.test(hash) ||
        url !== asset) { throw new Error("unapproved distribution archive") }
  } else if (recipe.kind === "browse") {
    const hex = Buffer.from(hash.slice(7), "base64").toString("hex")
    if (provenance.source !== "upstream-release" || !/^sha256-[A-Za-z0-9+/]{43}=$/.test(hash) ||
        url !== asset.replace("{hash}", hex)) { throw new Error("unapproved Browse archive") }
  } else if (recipe.kind !== "github-release" || provenance.source !== "upstream-release" ||
      url !== `https://github.com/${string(recipe.feed)}/releases/download/${asset}` || !/^sha256-[A-Za-z0-9+/]{43}=$/.test(hash)) {
    throw new Error("unapproved publisher URL or hash")
  }
  return request
}

function verify(path: string, hash: string) {
  const algorithm = hash.split("-")[0]
  if (algorithm + "-" + createHash(algorithm).update(readFileSync(path)).digest("base64") !== hash) {
    throw new Error("payload hash mismatch")
  }
}

const get = (uri: string) => fetch(uri, { redirect: "manual", signal: AbortSignal.timeout(180_000) })

async function download(url: string, path: string) {
  let response = await get(url)
  if (response.status === 302 && !url.startsWith("https://awscli.amazonaws.com/")) {
    const location = new URL(string(response.headers.get("location")))
    if (location.origin !== "https://release-assets.githubusercontent.com" || location.username || location.password) {
      throw new Error("unapproved release redirect")
    }
    response = await get(location.href)
  }
  if (response.status !== 200) { throw new Error(`release HTTP ${response.status}`) }
  await Bun.write(path, response)
}

export function packageReceipt(state: string, url: string, hash: string) {
  const key = createHash("sha256").update(JSON.stringify([url, hash])).digest("hex")
  return join(state, "admission", url.startsWith("https://static.crates.io/") ? "cargo" : "npm", key)
}

export function checkTwgReceipt(saved: ReturnType<typeof object>, executableHash: string, hours: Age, now: number) {
  if (saved.blocked !== undefined && saved.blocked !== false) { throw new Error("conflicting TWG publication evidence") }
  if (saved.executableHash !== executableHash) { throw new Error("TWG screened checksum mismatch") }
  age(string(saved.checksumDate), hours, now)
}

export async function stage(m: { stateDir: string; admissionBin?: string }, request: Request,
  hours: Age, path: string, options: Array<string>, refresh: boolean, offline = false) {
  const { hash, url } = request
  const recipe = object(request.recipe)
  const pin = object(request.pin)
  const npm = recipe.kind === "npm"
  const graph = recipe.id === "wrangler" || recipe.id === "wrangler-dependency"
  const cargo = recipe.kind === "cargo"
  const binding = recipe.binding ? string(recipe.binding) : undefined
  const version = string(pin.version)
  const packagePin = cargo ? artifact("cargo", string(recipe.id), version, Buffer.from(hash.slice(7), "base64").toString("hex"), url)
    : npm ? artifact("npm", string(recipe.feed), version, hash, url) : undefined
  const receipt = packageReceipt(m.stateDir, url, packagePin?.integrity ?? hash)
  const executableHash = recipe.id === "twg" ? string(object(Object.values(object(pin.systems))[0]).executableHash) : undefined
  let checksumDate: string | undefined
  const cargoLock = cargo ? string(recipe.lock).replace(/(name = "cargo-fframes"\nversion = ")\d+\.\d+\.\d+"/, (_, prefix) => prefix + version + '"') : undefined
  const warm = Bun.spawnSync(["nix-store", ...options, "--check-validity", path], { stderr: "ignore" }).success
  function verifyPayload(file: string) {
    verify(file, hash)
    if (recipe.kind === "aws") {
      const target = object(Object.values(object(pin.systems))[0])
      verifyAwsZip(file, string(target.signature), Buffer.from(hash.slice(7), "base64").toString("hex"), request.unchanged)
    }
  }
  if (warm) { verifyPayload(path) }
  if (executableHash && !offline) {
    const saved = existsSync(receipt) ? object(parse(readFileSync(receipt, "utf8"))[url]) : undefined
    try {
      const checksum = await twgChecksum(version)
      if (checksum.hash !== executableHash) { throw new Error("TWG publisher checksum mismatch") }
      checksumDate = new Date(checksum.time).toISOString()
      if (saved && checksumDate !== saved.checksumDate) { throw new Error("TWG publisher timestamp changed") }
    } catch (error) {
      if (!retryReason(error)) {
        if (saved) { atomic(receipt, JSON.stringify({ [url]: { ...saved, blocked: true } })) }
        throw error
      }
      if (refresh || !request.unchanged || !warm || !saved) { throw error }
      request.warmOnly = true
    }
    if (checksumDate) { age(checksumDate, hours, Date.now()) }
  }
  if (warm) {
    if (!packagePin) { return }
    if (existsSync(receipt)) {
      const text = readFileSync(receipt, "utf8")
      const ledger = parseLedger(text)
      const r = covered(packagePin, ledger, hours, Date.now())
      if (executableHash) {
        const saved = object(parse(text)[url])
        const reconfirmed = checksumDate && saved.blocked === true
        if (reconfirmed) { saved.blocked = false }
        checkTwgReceipt(saved, executableHash, hours, Date.now())
        if (reconfirmed) { atomic(receipt, JSON.stringify({ [url]: saved })) }
      }
      if (cargoLock && object(parse(text)[url]).lock !== cargoLock) {
        throw new Error("screened Cargo.lock differs from reviewed dependencies")
      }
      if (r.releaseDate !== pin.published || (refresh && !graph && await publication(r, undefined, true, binding) !== r.releaseDate)) { throw new Error("registry publication mismatch") }
      return r
    }
  }
  if (offline || request.warmOnly) { throw new Error("missing offline tool payload or screening receipt") }
  const dir = mkdtempSync(join(tmpdir(), "office-tool-"))
  const file = join(dir, "source")
  try {
    let evidence
    if (packagePin) {
      if (!m.admissionBin) { throw new Error("missing cold Socket Firewall receipt; enable office.policy.screening") }
      const ledger = await screen([packagePin], m.admissionBin, hours, undefined, undefined, { file, published: string(pin.published), binding, cargoLock, graph })
      evidence = covered(packagePin, ledger, hours, Date.now())
      atomic(receipt, JSON.stringify({ [url]: { ...evidence, lock: cargoLock, executableHash, checksumDate } }))
    } else {
      await download(url, file)
    }
    verifyPayload(file)
    const result = Bun.spawnSync(["nix-store", ...options, "--add-fixed", hash.split("-")[0], file])
    if (!result.success || result.stdout.toString().trim() !== path) { throw new Error("fixed-output import mismatch") }
    verify(path, hash)
    return evidence
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
