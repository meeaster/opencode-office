import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { list, object, parse, string } from "./admission-json.ts"
import { age, artifact, metadata, releaseTime, retryReason, TooYoung } from "./admission-packages.ts"
import type { Request } from "./admission-profile.ts"
import { atomic } from "./commands/secrets.ts"
import type { Metadata } from "./update-tools.ts"

export interface WranglerPackage {
  name: string
  version: string
  published: string
  hash: string
  url: string
}

// Only the reviewed Linux x64 glibc runtime graph can introduce registry
// requests. Membership alone never permits a download: require reachability
// from the selected Wrangler release and a cold screening receipt per archive.
const reviewed = new Set(`
@cloudflare/kv-asset-handler @cloudflare/unenv-preset @cloudflare/workerd-linux-64
@cloudflare/workers-types @cloudflare/workers-utils @cspotcode/source-map-support
@esbuild/linux-x64 @img/colour @img/sharp-libvips-linux-x64 @img/sharp-linux-x64
@jridgewell/resolve-uri @jridgewell/sourcemap-codec @jridgewell/trace-mapping
@poppinss/colors @poppinss/dumper @poppinss/exception @sindresorhus/is @speed-highlight/core
@types/node @types/node-fetch @types/ws @types/yargs @types/yargs-parser
abort-controller agentkeepalive async-function async-generator-function asynckit
call-bind-apply-helpers chalk cloudflare combined-stream cookie delayed-stream detect-libc
devtools-protocol dotenv dunder-proto error-stack-parser-es es-define-property es-errors
es-object-atoms es-set-tostringtag esbuild event-target-shim form-data form-data-encoder
formdata-node function-bind generator-function get-intrinsic get-proto gopd has-symbols
has-tostringtag hasown humanize-ms kleur math-intrinsics mime-db mime-types miniflare
ms node-domexception node-fetch path-to-regexp pathe semver sharp supports-color tr46
undici undici-types unenv web-streams-polyfill webidl-conversions whatwg-url workerd ws
youch youch-core zod
`.trim().split(/\s+/))

const native = new Map([
  ["esbuild", "@esbuild/linux-x64"],
  ["workerd", "@cloudflare/workerd-linux-64"],
  ["sharp", "@img/sharp-linux-x64"],
])
const vips = "@img/sharp-libvips-linux-x64"
const versionPattern = /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/

function archive(name: string, version: string, published: string, hash: string, url: string) {
  if (!versionPattern.test(version) || (name !== "wrangler" && !reviewed.has(name))) {
    throw new Error(`unapproved Wrangler package: ${name}@${version}`)
  }
  releaseTime(published)
  artifact("npm", name, version, hash, url)
  return { name, version, published, hash, url }
}

export function wranglerPackages(value: unknown): Array<WranglerPackage> {
  const packages = list(value).map(item => {
    const p = object(item)
    return archive(string(p.name), string(p.version), string(p.published), string(p.hash), string(p.url))
  })
  const names = new Map(packages.map(p => [p.name, p.version]))
  if (names.has("wrangler") || packages.some((p, i) => i > 0 && p.name <= packages[i - 1].name) ||
      !names.has(vips) || [...native].some(([parent, child]) => !names.has(parent) || names.get(child) !== names.get(parent))) {
    throw new Error("invalid Wrangler graph or native bindings")
  }
  return packages
}

type RecordData = ReturnType<typeof object>

function edges(entry: RecordData, optionalPeers: Map<string, Array<string>>) {
  const name = string(entry.name)
  for (const [key, platform] of [["os", "linux"], ["cpu", "x64"], ["libc", "glibc"]]) {
    if (entry[key] && !list(entry[key]).includes(platform)) { throw new Error(`unsupported Wrangler platform: ${name}`) }
  }
  if (entry.bundleDependencies || entry.bundledDependencies) { throw new Error(`bundled Wrangler dependencies: ${name}`) }
  const deps = object(entry.dependencies ?? {})
  const optional = object(entry.optionalDependencies ?? {})
  const binding = native.get(name)
  if (binding && optional[binding] !== entry.version) { throw new Error(`missing native binding: ${binding}`) }
  for (const [key, value] of Object.entries(optional)) {
    if (key === binding || (key === vips && (name === "sharp" || name === native.get("sharp")))) {
      deps[key] = value
    } else if (!(name === "wrangler" && key === "fsevents") &&
        !(name === "esbuild" && key.startsWith("@esbuild/")) &&
        !(name === "workerd" && key.startsWith("@cloudflare/workerd-")) &&
        !(name === "sharp" && key.startsWith("@img/sharp-"))) {
      throw new Error(`unreviewed optional Wrangler dependency: ${key}`)
    }
  }
  const meta = object(entry.peerDependenciesMeta ?? {})
  const peers = object(entry.peerDependencies ?? {})
  const result = Object.entries(deps).map(([key, value]) => [key, string(value)] as const)
  for (const [key, value] of Object.entries(peers)) {
    if (object(meta[key] ?? {}).optional === true) {
      optionalPeers.set(key, [...optionalPeers.get(key) ?? [], string(value)])
    } else {
      result.push([key, string(value)])
    }
  }
  return result
}

// Resolve one flat tree, rejecting conflicting ranges instead of guessing a
// nested npm layout. Admission repeats this walk with the locked versions so
// that later registry releases cannot silently alter a previously held tree.
export async function wranglerGraph(root: unknown, version: string, get: Metadata, hours: number, now: number,
  locked?: Array<WranglerPackage>) {
  const registry = object(root)
  if (registry.name !== "wrangler") { throw new Error("Wrangler registry mismatch") }
  const selected = new Map<string, WranglerPackage>()
  const ranges = new Map<string, Array<string>>()
  const optionalPeers = new Map<string, Array<string>>()
  const pins = locked && new Map(locked.map(p => [p.name, p]))
  function accept(name: string, v: string, raw: unknown, published: string) {
    const entry = object(raw)
    if (entry.name !== name || entry.version !== v || (name === "wrangler" && entry.deprecated)) {
      throw new Error(`Wrangler registry mismatch: ${name}`)
    }
    const dist = object(entry.dist)
    const file = archive(name, v, published, string(dist.integrity), string(dist.tarball))
    if (name !== "wrangler") { selected.set(name, file) }
    for (const [key, range] of edges(entry, optionalPeers)) {
      if (!reviewed.has(key) || !/^(?:\*|[~^]?\d+\.\d+\.\d+(?:-[\w.-]+)?)$/.test(range)) {
        throw new Error(`unreviewed Wrangler dependency: ${key}@${range}`)
      }
      const constraints = ranges.get(key) ?? []
      constraints.push(range)
      ranges.set(key, constraints)
    }
    return file
  }
  const primary = accept("wrangler", version, object(registry.versions)[version], string(object(registry.time)[version]))
  async function resolve(name: string) {
    const data = object(await get(`https://registry.npmjs.org/${name.replace("/", "%2f")}`))
    if (data.name !== name) { throw new Error(`Wrangler registry mismatch: ${name}`) }
    const versions = object(data.versions)
    const time = object(data.time)
    const constraints = ranges.get(name) ?? []
    const candidates = (pins ? [string(pins.get(name)?.version)] : Object.keys(versions))
      .filter(v => versionPattern.test(v) && constraints.every(r => Bun.semver.satisfies(v, r)))
      .sort((a, b) => Bun.semver.order(b, a))
    let wait: TooYoung | undefined
    for (const v of candidates) {
      const published = string(time[v])
      try {
        age(published, hours, now)
      } catch (error) {
        if (!TooYoung.is(error)) { throw error }
        wait = error
        continue
      }
      return { name, v, raw: versions[v], published }
    }
    throw wait ?? new Error(`no compatible Wrangler dependency: ${name}`)
  }
  for (;;) {
    const pending = [...ranges.keys()].filter(name => !selected.has(name)).sort()
    if (!pending.length) { break }
    for (let i = 0; i < pending.length; i += 6) {
      const batch = await Promise.all(pending.slice(i, i + 6).map(resolve))
      for (const { name, v, raw, published } of batch) { accept(name, v, raw, published) }
    }
  }
  for (const [key, constraints] of ranges) {
    const required = constraints.concat(optionalPeers.get(key) ?? [])
    if (!required.every(range => Bun.semver.satisfies(string(selected.get(key)?.version), range))) {
      throw new Error(`conflicting Wrangler ranges: ${key}`)
    }
  }
  const packages = wranglerPackages([...selected.values()].sort((a, b) => a.name < b.name ? -1 : 1))
  if (locked && !isDeepStrictEqual(locked, packages)) { throw new Error("Wrangler dependency lock mismatch") }
  return { ...primary, packages }
}

export function wranglerRequests(target: RecordData, provenance: RecordData, system: string): Array<Request> {
  const packages = wranglerPackages(target.packages)
  const deps = list(provenance.dependencies)
  if (system !== "x86_64-linux" || deps.length !== packages.length) { throw new Error("Wrangler graph mismatch") }
  return packages.map(({ name, version, published, hash, url }, i) => {
    const p = object(deps[i])
    if (p.source !== "npm" || p.version !== version || p.url !== url || p.releaseDate !== published ||
        p.hash !== hash || p.artifacts || p.dependencies) { throw new Error("Wrangler package mismatch") }
    return { url, hash, recipe: { kind: "npm", id: "wrangler-dependency", feed: name, systems: { [system]: { asset: name } } },
      pin: { version, published, systems: { [system]: { url, hash } } } }
  })
}

// Call before staging any child. This record authenticates the graph only;
// every payload still needs its own receipt, age check and digest verification.
export async function verifyWrangler(request: Request, stateDir: string, hours: number, offline: boolean, refresh: boolean,
  get: Metadata = async url => parse(await metadata(url))) {
  const pin = object(request.pin)
  const target = object(object(pin.systems)["x86_64-linux"])
  const packages = wranglerPackages(target.packages)
  const now = Date.now()
  for (const p of packages) { age(p.published, hours, now) }
  const root = archive("wrangler", string(pin.version), string(pin.published), request.hash, request.url)
  const text = JSON.stringify({ ...root, packages })
  const record = join(stateDir, "admission", "wrangler", createHash("sha256").update(text).digest("hex"))
  const saved = existsSync(record) ? readFileSync(record, "utf8") : undefined
  if (offline || !refresh) {
    if (saved === text) { return }
    if (saved === "blocked") { throw new Error("conflicting Wrangler graph; reconfirm with --verify-metadata") }
    if (offline) { throw new Error("missing verified offline Wrangler graph") }
  }
  try {
    const actual = await wranglerGraph(await get("https://registry.npmjs.org/wrangler"), root.version, get, hours, now, packages)
    if (!isDeepStrictEqual(actual, { ...root, packages })) { throw new Error("Wrangler registry graph mismatch") }
  } catch (error) {
    if (saved === text && !retryReason(error)) { atomic(record, "blocked") }
    throw error
  }
  atomic(record, text)
}
