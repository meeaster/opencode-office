import { awsArchive, awsAsset, awsFeed, awsRelease } from "./admission-aws.ts"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { list, object, parse, string } from "./admission-json.ts"
import { minimumHours, networkCode, npmDependencies, TooYoung } from "./admission-packages.ts"
import { wranglerGraph, wranglerPackages } from "./wrangler.ts"
import type { Office } from "./update-discovery.ts"
import { distribution, distributionEvidence, twgChecksum, versions as distributionVersions } from "./distributions.ts"
import { rustFeed, rustRelease, rustURL, rustVersions } from "./update-rust.ts"
import { lockedRequest } from "./admission-stage.ts"

interface Archive { url: string; hash: string }
interface Artifact extends Archive {
  packages?: ReturnType<typeof wranglerPackages>
  binding?: Archive & { published: string }
  components?: Array<Archive>
  executableHash?: string
  signature?: string
}
export interface Pin { version: string; published: string; systems: Record<string, Artifact> }
export type Pins = Record<string, Pin>
type PublisherRecord = ReturnType<typeof object>
export type Metadata = (url: string) => Promise<PublisherRecord | Array<PublisherRecord>>

const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
function versionOf(id: string, value: string) {
  if (id === "imagemagick") {
    const match = /^(\d+\.\d+\.\d+)-(\d+)$/.exec(value)
    return match?.[1] ?? ""
  }
  if (id !== "yt-dlp") { return value }
  if (!/^\d{4}\.\d\d\.\d\d$/.test(value)) { return "" }
  const day = value.replaceAll(".", "-")
  return Number.isFinite(Date.parse(day)) && new Date(day).toISOString().startsWith(day)
    ? value.split(".").map(Number).join(".") : ""
}
function order(id: string, a: string, b: string) {
  const result = Bun.semver.order(versionOf(id, a), versionOf(id, b))
  return result || (id === "imagemagick" ? Number(a.split("-")[1]) - Number(b.split("-")[1]) : 0)
}
const sri = /^(sha256-[A-Za-z0-9+/]{43}=|sha512-[A-Za-z0-9+/]{86}==)$/
const npm = /^(?:@[\w-]+\/)?[\w-][\w.-]*$/
const github = /^[\w-]+\/[\w-][\w.-]*$/

export const releaseLimit = 200

async function releasePage(get: Metadata, feed: string, page: number, pageSize: number) {
  const suffix = page === 1 ? "" : `&page=${page}`
  const url = `https://api.github.com/repos/${feed}/releases?per_page=${pageSize}${suffix}`
  try {
    return await get(url)
  } catch (error) {
    const code = networkCode(error)
    const serverError = error instanceof Error && "status" in error && typeof error.status === "number" && error.status >= 500
    if (!serverError && code !== "TimeoutError" && code !== "ETIMEDOUT") { throw error }
    return get(url)
  }
}

export function date(value: unknown) {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value) ||
      !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 19) !== value.slice(0, 19)) { throw new Error("invalid metadata date") }
  return Date.parse(value)
}

export function lockText(pins: Pins) {
  return JSON.stringify({ version: 1, tools: pins }, (_, value: unknown) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : value, 2) + "\n"
}

export function readPins(file: string) {
  const lock = parse(readFileSync(file, "utf8"))
  if (lock.version !== 1) { throw new Error("unsupported tools.lock.json version") }
  const pins: Pins = {}
  for (const [id, value] of Object.entries(object(lock.tools))) {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) { throw new Error("invalid tool id") }
    const pin = object(value)
    const version = string(pin.version)
    const published = string(pin.published)
    date(published)
    if (!stable.test(versionOf(id, version))) { throw new Error(`invalid ${id} version`) }
    const systems = Object.fromEntries(Object.entries(object(pin.systems)).map(([system, entry]) => {
      const { url, hash, binding, components, executableHash, packages, signature } = object(entry)
      if (!sri.test(string(hash))) { throw new Error(`invalid ${id} hash`) }
      if (id === "wrangler" || packages !== undefined) {
        if (id !== "wrangler" || system !== "x86_64-linux" || binding || components || !string(hash).startsWith("sha512-")) {
          throw new Error("unexpected npm graph")
        }
        return [system, { url: string(url), hash: string(hash), packages: wranglerPackages(packages) }]
      }
      if (id === "aws-cli") {
        if (!/^[A-Za-z0-9+/]+=*$/.test(string(signature))) { throw new Error("invalid AWS CLI signature") }
        return [system, { url: string(url), hash: string(hash), signature: string(signature) }]
      }
      if (id === "twg") {
        if (!/^[a-f0-9]{64}$/.test(string(executableHash))) { throw new Error("invalid TWG executable hash") }
        return [system, { url: string(url), hash: string(hash), executableHash: string(executableHash) }]
      }
      if (components !== undefined) {
        if (id !== "rust" || binding) { throw new Error("unexpected components") }
        return [system, { url: string(url), hash: string(hash), components: list(components).map(item => {
          const child = object(item)
          if (!sri.test(string(child.hash))) { throw new Error("invalid component hash") }
          return { url: string(child.url), hash: string(child.hash) }
        }) }]
      }
      if (binding !== undefined) {
        const child = object(binding)
        const published = string(child.published)
        date(published)
        if (!sri.test(string(child.hash))) { throw new Error(`invalid ${id} binding hash`) }
        return [system, { url: string(url), hash: string(hash), binding: { published, url: string(child.url), hash: string(child.hash) } }]
      }
      return [system, { url: string(url), hash: string(hash) }]
    }))
    pins[id] = { version, published, systems }
  }
  return pins
}

function recipe(m: Office, id: string, previous?: Pin) {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) { throw new Error("invalid recipe id") }
  const data = parse(readFileSync(join(m.update.recipes, id, "recipe.json"), "utf8"))
  const feed = string(data.feed)
  const kind = data.kind
  if (data.id !== id || !((kind === "github-release" ? github.test(feed) : kind === "npm" ? npm.test(feed) :
    kind === "aws" ? id === "aws-cli" && feed === awsFeed :
    kind === "rust" ? id === "rust" && feed === rustFeed :
    kind === "cargo" ? id === "cargo-fframes" && feed === "https://index.crates.io/ca/rg/cargo-fframes" :
    kind === "distribution" ? distribution(id, feed) :
    kind === "browse" && id === "browse" && feed === "https://anoma.ly/release/browse/cli/stable.json"))) {
    throw new Error("invalid release recipe")
  }
  const systems = object(data.systems)
  const assets = Object.fromEntries([...new Set([m.update.system, ...Object.keys(previous?.systems ?? {})])].map(system => {
    const asset = string(object(systems[system]).asset)
    if (kind === "aws" ? system !== "x86_64-linux" || asset !== awsAsset :
      kind === "npm" ? !npm.test(asset) : kind === "distribution" || kind === "cargo" || kind === "rust" ? !asset.startsWith("https://") :
      kind === "browse" ? !asset.startsWith("https://anoma.ly/release/browse/files/{hash}/") :
      !/^[\w.-]*\{version\}[\w.-]*\/[\w.{}+-]+$/.test(asset)) {
      throw new Error("invalid recipe asset")
    }
    return [system, asset]
  }))
  function url(asset: string, version: string, hash = "") {
    if (kind === "rust") { return rustURL(asset, string(previous?.published).slice(0, 10), version) }
    if (kind === "aws" || kind === "distribution" || kind === "cargo") { return asset.replaceAll("{version}", version) }
    if (kind === "browse") {
      return asset.replace("{version}", version).replace("{hash}", Buffer.from(hash.slice(7), "base64").toString("hex"))
    }
    return kind === "npm"
      ? `https://registry.npmjs.org/${asset}/-/${asset.split("/").at(-1)}-${version}.tgz`
      : `https://github.com/${feed}/releases/download/${asset.replaceAll("{version}", version)}`
  }
  if (previous && Object.entries(assets).some(([system, asset]) => previous.systems[system]?.url !== url(asset, previous.version, previous.systems[system]?.hash))) {
    throw new Error("invalid tools.lock.json release provenance")
  }
  const binding = data.binding === undefined ? undefined : string(data.binding)
  if (binding && (kind !== "npm" || !npm.test(binding) ||
      (previous && previous.systems[m.update.system].binding?.url !== url(binding, previous.version)))) {
    throw new Error("invalid npm binding")
  }
  const components = kind === "rust" ? list(object(systems[m.update.system]).components).map(string) : []
  if (previous && kind === "rust") {
    const files = previous.systems[m.update.system].components
    if (files?.length !== components.length || components.some((asset, i) => files[i].url !== url(asset, previous.version))) {
      throw new Error("invalid Rust component set")
    }
  }
  return { feed, assets, kind, url, binding, components }
}

export class NewRelease extends Error {
  static is(error: unknown): error is NewRelease {
    return error instanceof Error && error.constructor === NewRelease
  }

  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : "release lookup failed", { cause })
  }
}

export function toolHours(m: Office, tool: Office["tools"][string]) {
  const base = typeof tool.minAgeHours === "number" ? { toolHours: tool.minAgeHours } : m.policy.minimumReleaseAgeHours
  return Math.max(minimumHours(base), ...Object.keys(tool.floors ?? {}).map(key => m.policy.ages[key] ?? 0))
}

// A Wrangler version can resolve to several valid trees. A change to the
// working tree's dependency pins requires the same review as a root change.
export function matchesSelection(m: Office, tool: Office["tools"][string], pin?: Pin) {
  if (!pin || pin.version !== tool.version) { return false }
  if (tool.recipe === "wrangler" && tool.provenance) {
    try {
      lockedRequest({ version: 1, tools: { wrangler: pin } }, "wrangler", object(m.admissionRecipes),
        m.update.system, object(tool.provenance))
    } catch { return false }
  }
  return true
}

// Publisher metadata only. Admission must independently verify the exact bytes and their eligibility.
export async function select(m: Office, tool: Office["tools"][string], previous: Pin | undefined,
  now: number, get: Metadata, deferred: Array<string>, below?: string, payloads = true) {
  const id = string(tool.recipe)
  const { feed, assets, kind, url, binding, components } = recipe(m, id, previous)
  const minimum = toolHours(m, tool)
  const dependencyHours = toolHours(m, { ...tool, minAgeHours: null })
  const cutoff = now - minimum * 3_600_000
  if (!Number.isFinite(cutoff)) { throw new Error("invalid release age") }
  if (previous && !matchesSelection(m, tool, previous)) { throw new Error("applied selection differs from tools.lock.json") }
  if (tool.hold && !stable.test(versionOf(id, tool.hold))) { throw new Error("invalid hold") }
  if (previous && tool.hold === previous.version) { return previous }
  function wanted(version: string) {
    const comparable = versionOf(id, version)
    return stable.test(comparable) && (!below || order(id, version, below) < 0) &&
      (tool.hold ? version === tool.hold : !previous || order(id, version, previous.version) > 0) &&
      Object.values(tool.floors).every(floor => id === "imagemagick" && versionOf(id, floor)
        ? order(id, version, floor) >= 0 : Bun.semver.satisfies(comparable, ">=" + (versionOf(id, floor) || floor)))
  }
  function young(version: string, time: number, hours = minimum) {
    if (time <= now - hours * 3_600_000) { return false }
    deferred.push(`${id} ${version}: younger than ${hours}h; eligible from ${new Date(time + hours * 3_600_000).toISOString()}`)
    return true
  }
  if (kind === "aws") {
    // Only finding, fetching and verifying a new release may be skipped. A wrong
    // hold or applied lock above still refuses.
    try {
      // A hold may be older than the newest page of tags.
      const tags = tool.hold ? [tool.hold] : list(await get("https://api.github.com/repos/aws/aws-cli/tags?per_page=100"))
        .map(tag => string(object(tag).name))
      const newer = tags.filter(v => v.startsWith("2.") && wanted(v)).sort((a, b) => Bun.semver.order(b, a))
      let unsigned = 0
      for (const version of newer) {
        const release = await awsRelease(version)
        if (!release) {
          unsigned++
          continue
        }
        const { url, signature, published, time } = release
        if (young(version, time)) { continue }
        if (!m.policy.sources?.releases?.some(prefix => prefix.endsWith("/") && url.startsWith(prefix))) {
          throw new Error("unapproved release URL")
        }
        // A report needs no payload. Only --lock and apply verify and hash it.
        const hash = payloads ? await awsArchive(url, signature) : ""
        return { version, published, systems: { [m.update.system]: { url, hash, signature } } }
      }
      if (newer.length && unsigned === newer.length) {
        throw new Error(`no readable AWS CLI signature for ${newer.join(", ")}`)
      }
      if (tool.hold) { throw new Error(`no eligible release for ${id} ${tool.hold}`) }
    } catch (error) {
      throw new NewRelease(error)
    }
  } else if (kind === "rust") {
    const versions = rustVersions(await get(feed)).filter(wanted).sort((a, b) => Bun.semver.order(b, a))
    for (const version of versions) {
      const { published, time, files } = await rustRelease(version, [assets[m.update.system], ...components])
      if (young(version, time, Math.max(minimum, dependencyHours))) { continue }
      return { version, published, systems: { [m.update.system]: { ...files[0], components: files.slice(1) } } }
    }
  } else if (kind === "cargo") {
    const rows = list(await get(feed)).map(object)
      .filter(row => row.name === id && row.yanked === false && wanted(string(row.vers)))
      .sort((a, b) => Bun.semver.order(string(b.vers), string(a.vers)))
    for (const row of rows) {
      const version = string(row.vers)
      const published = string(row.pubtime)
      if (young(version, date(published))) { continue }
      const hex = string(row.cksum)
      if (!/^[0-9a-f]{64}$/.test(hex)) { throw new Error("invalid crate checksum") }
      const hash = "sha256-" + Buffer.from(hex, "hex").toString("base64")
      return { version, published, systems: { [m.update.system]: { url: url(assets[m.update.system], version), hash } } }
    }
  } else if (kind === "distribution" && distribution(id, feed)) {
    const releases = distributionVersions(id, await get(feed)).filter(wanted).sort((a, b) => Bun.semver.order(b, a))
    for (const version of releases) {
      const evidence = await distributionEvidence(id, version)
      if (evidence.url !== url(assets[m.update.system], version)) { throw new Error("unexpected distribution URL") }
      const time = Math.ceil(evidence.time / 1000) * 1000
      if (young(version, time)) { continue }
      const hash = "sha256-" + Buffer.from(evidence.hex, "hex").toString("base64")
      return { version, published: new Date(time).toISOString(), systems: { [m.update.system]: { url: evidence.url, hash } } }
    }
  } else if (kind === "browse") {
    const data = object(await get(feed))
    const release = object(data.release)
    const target = object(object(release.targets)["linux-x64-baseline-musl"])
    const version = string(release.version)
    const published = string(data.published_at)
    const hex = string(target.sha256)
    const hash = "sha256-" + Buffer.from(hex, "hex").toString("base64")
    const location = url(assets[m.update.system], version, hash)
    if (data.schema !== 1 || data.app !== "browse" || data.artifact !== "cli" || data.channel !== "stable" ||
        !stable.test(version) || !/^[0-9a-f]{64}$/.test(hex) || location !== "https://anoma.ly" + target.url) {
      throw new Error("invalid Browse channel or artifact")
    }
    if (wanted(version) && !young(version, date(published))) {
      return { version, published, systems: { [m.update.system]: { url: location, hash } } }
    }
  } else if (kind === "npm") {
    const registry = new Map<string, ReturnType<typeof object>>()
    for (const name of new Set([feed, ...Object.values(assets), ...binding ? [binding] : []])) {
      const pack = object(await get(`https://registry.npmjs.org/${name.replace("/", "%2f")}`))
      if (pack.name !== name) { throw new Error("registry package mismatch") }
      registry.set(name, pack)
    }
    const versions = Object.keys(object(registry.get(feed)?.versions)).filter(wanted).sort((a, b) => Bun.semver.order(b, a))
    for (const version of versions) {
      if (object(object(registry.get(feed)?.versions)[version]).deprecated) { continue }
      const published = string(object(registry.get(feed)?.time)[version])
      if (young(version, date(published))) { continue }
      if (id === "wrangler") {
        try {
          const graph = await wranglerGraph(registry.get(feed), version, get, dependencyHours, now)
          const { url, hash, packages } = graph
          return { version, published, systems: { [m.update.system]: { url, hash, packages } } }
        } catch (error) {
          if (!TooYoung.is(error)) { throw error }
          deferred.push(`wrangler ${version}: dependency ${error.message}; eligible from ${error.eligibleAt}`)
          continue
        }
      }
      const executable = id === "twg" ? await twgChecksum(version) : undefined
      if (executable && young(version, executable.time)) { continue }
      function archive(asset: string): Archive {
        const entry = object(object(registry.get(asset)?.versions)[version])
        npmDependencies(entry, asset === feed ? binding : undefined)
        const dist = object(entry.dist)
        const hash = string(dist.integrity)
        if (entry.name !== asset || entry.version !== version || dist.tarball !== url(asset, version) || !hash.startsWith("sha512-") || !sri.test(hash)) {
          throw new Error("invalid registry artifact")
        }
        return { url: url(asset, version), hash }
      }
      let child: Artifact["binding"]
      if (binding) {
        const time = string(object(registry.get(binding)?.time)[version])
        if (young(version, date(time), dependencyHours)) { continue }
        child = { ...archive(binding), published: time }
      }
      const systems = Object.fromEntries(Object.entries(assets).map(([system, asset]) => {
        const file: Artifact = archive(asset)
        if (child) { file.binding = child }
        if (executable) { file.executableHash = executable.hash }
        return [system, file]
      }))
      return { version, published, systems }
    }
  } else {
    const template = Object.values(assets)[0].split("/")[0]
    const first = new Set<string>()
    const pageSize = 100
    let foundBaseline = false
    const pageLimit = releaseLimit / pageSize
    let truncated = false
    const candidates: Array<{ version: string; release: PublisherRecord }> = []
    function published(release: PublisherRecord) {
      const tag = string(release.tag_name)
      const version = id === "imagemagick" ? tag : tag.match(/\d+\.\d+\.\d+/)?.[0]
      return release.draft === false && release.prerelease === false && version &&
        template.replace("{version}", version) === tag && stable.test(versionOf(id, version)) ? [{ version, release }] : []
    }
    for (let page = 1; ; page++) {
      const releases = list(await releasePage(get, feed, page, pageSize)).map(object)
      const rows = releases.flatMap(published).filter(row => wanted(row.version))
      candidates.push(...rows)
      const baseline = previous ? releases.findIndex(r => r.tag_name === template.replace("{version}", previous.version)) : -1
      if (baseline >= 0) { foundBaseline = true }
      if (releases.length) {
        const tag = string(releases[0].tag_name)
        if (first.has(tag)) { throw new Error("non-advancing releases") }
        first.add(tag)
      }
      if (releases.length < pageSize || (tool.hold && rows.length)) { break }
      // Later pages hold older releases. A higher version can hide there if the
      // installed one was a later backport, so stop only if the releases below it
      // exist and descend in version.
      if (previous && !tool.hold && baseline >= 0) {
        const older = [previous.version, ...releases.slice(baseline + 1).flatMap(published).map(row => row.version)]
        if (older.length > 1 && older.every((version, i) => !i || order(id, version, older[i - 1]) < 0)) { break }
      }
      if (page === pageLimit) { truncated = true; break }
    }
    // GitHub orders publications, not versions. A backport can fill the first page.
    candidates.sort((a, b) => order(id, b.version, a.version))
    for (const { version, release } of candidates) {
      const published = string(release.published_at)
      if (young(version, date(published))) { continue }
      const files = list(release.assets).map(object)
      let latest = date(published)
      const systems = Object.fromEntries(Object.entries(assets).map(([system, asset]) => {
        const location = url(asset, version)
        const file = files.find(f => f.browser_download_url === location)
        if (!file || file.name !== location.split("/").at(-1) || !/^sha256:[0-9a-f]{64}$/.test(string(file.digest))) {
          throw new Error(`invalid ${id} release asset`)
        }
        latest = Math.max(latest, date(file.created_at))
        return [system, { url: location, hash: "sha256-" + Buffer.from(string(file.digest).slice(7), "hex").toString("base64") }]
      }))
      if (!young(version, latest)) { return { version, published, systems } }
    }
    if (truncated && (!foundBaseline || tool.hold)) { throw new Error(`no eligible ${id} release found within ${pageLimit} pages (${pageLimit * pageSize} releases)`) }
  }
  if (!previous || tool.hold) { throw new Error(`no eligible release for ${id} ${tool.hold ?? ""}`) }
  return previous
}
