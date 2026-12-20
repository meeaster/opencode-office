import { createHash } from "node:crypto"
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { object, parse, string } from "./admission-json.ts"
import { artifact, covered, parseLedger, policyPath, publication, screen } from "./admission-packages.ts"
import type { Age } from "./admission-packages.ts"
import type { Request } from "./admission-profile.ts"
import { atomic } from "./commands/secrets.ts"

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
  if (recipe.id !== id || !/^\d+\.\d+\.\d+$/.test(version) || provenance.version !== version ||
      provenance.releaseDate !== pin.published || provenance.url !== url || provenance.hash !== hash ||
      provenance.dependencies || provenance.artifacts) { throw new Error("lock/recipe provenance mismatch") }
  if (recipe.kind === "npm") {
    if (provenance.source !== "npm" || asset !== recipe.feed) { throw new Error("unapproved npm publisher") }
    artifact("npm", asset, version, hash, url)
  } else if (recipe.kind !== "github-release" || provenance.source !== "upstream-release" ||
      url !== `https://github.com/${string(recipe.feed)}/releases/download/${asset}` || !/^sha256-[A-Za-z0-9+/]{43}=$/.test(hash)) {
    throw new Error("unapproved publisher URL or hash")
  }
  return { hash, url, recipe, pin: { version, published: pin.published, systems: { [system]: { url, hash } } } }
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
  if (response.status === 302) {
    const location = new URL(string(response.headers.get("location")))
    if (location.origin !== "https://release-assets.githubusercontent.com" || location.username || location.password) {
      throw new Error("unapproved release redirect")
    }
    response = await get(location.href)
  }
  if (response.status !== 200) { throw new Error(`release HTTP ${response.status}`) }
  await Bun.write(path, response)
}

export function npmReceipt(state: string, url: string, hash: string) {
  const key = createHash("sha256").update(JSON.stringify([url, hash])).digest("hex")
  return join(state, "admission", "npm", key)
}

export async function stage(m: { stateDir: string; admissionBin?: string }, request: Request,
  hours: Age, path: string, options: Array<string>, refresh: boolean, offline = false) {
  const { hash, url } = request
  const recipe = object(request.recipe)
  const pin = object(request.pin)
  const npm = recipe.kind === "npm"
  const receipt = npmReceipt(m.stateDir, url, hash)
  const warm = Bun.spawnSync(["nix-store", ...options, "--check-validity", path], { stderr: "ignore" }).success
  if (warm) {
    verify(path, hash)
    if (!npm) { return }
    if (existsSync(receipt)) {
      const ledger = parseLedger(readFileSync(receipt, "utf8"))
      const r = covered(artifact("npm", string(recipe.feed), string(pin.version), hash, url), ledger, hours, Date.now())
      if (r.releaseDate !== pin.published || (refresh && await publication(r, undefined, true) !== r.releaseDate)) { throw new Error("registry publication mismatch") }
      return r
    }
  }
  if (offline) { throw new Error("missing offline tool payload or screening receipt") }
  const dir = mkdtempSync(join(tmpdir(), "office-tool-"))
  const file = join(dir, "source")
  try {
    let evidence
    if (npm) {
      if (!m.admissionBin) { throw new Error("missing cold Socket Firewall receipt; enable office.policy.screening") }
      const a = artifact("npm", string(recipe.feed), string(pin.version), hash, url)
      const ledger = await screen([a], m.admissionBin, hours, undefined, undefined, { file, published: string(pin.published) })
      evidence = covered(a, ledger, hours, Date.now())
      atomic(receipt, JSON.stringify(ledger))
    } else {
      await download(url, file)
    }
    verify(file, hash)
    const result = Bun.spawnSync(["nix-store", ...options, "--add-fixed", hash.split("-")[0], file])
    if (!result.success || result.stdout.toString().trim() !== path) { throw new Error("fixed-output import mismatch") }
    verify(path, hash)
    return evidence
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
