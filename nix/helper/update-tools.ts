import { readFileSync } from "node:fs"
import { join } from "node:path"
import { list, object, parse, string } from "./admission-json.ts"
import { minimumHours } from "./admission-packages.ts"
import type { Office } from "./update-discovery.ts"

interface Artifact { url: string; hash: string }
export interface Pin { version: string; published: string; systems: Record<string, Artifact> }
export type Pins = Record<string, Pin>
type PublisherRecord = ReturnType<typeof object>
export type Metadata = (url: string) => Promise<PublisherRecord | Array<PublisherRecord>>

const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const sri = /^(sha256-[A-Za-z0-9+/]{43}=|sha512-[A-Za-z0-9+/]{86}==)$/
const npm = /^(?:@[\w-]+\/)?[\w-][\w.-]*$/
const github = /^[\w-]+\/[\w-][\w.-]*$/

const pageSize = 10
const pageLimit = 20

export function networkCode(error: unknown) {
  const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error
  if (cause instanceof Error) {
    return "code" in cause && typeof cause.code === "string" ? cause.code : cause.name
  }
}

async function releasePage(get: Metadata, feed: string, page: number) {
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
      !Number.isFinite(Date.parse(value))) { throw new Error("invalid metadata date") }
  return Date.parse(value)
}

export function lockText(pins: Pins) {
  return JSON.stringify({ version: 1, tools: pins }, (_, value: unknown) =>
    value && typeof value === "object" ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : value, 2) + "\n"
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
    if (!stable.test(version)) { throw new Error(`invalid ${id} version`) }
    const systems = Object.fromEntries(Object.entries(object(pin.systems)).map(([system, entry]) => {
      const { url, hash } = object(entry)
      if (!sri.test(string(hash))) { throw new Error(`invalid ${id} hash`) }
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
  if (data.id !== id || !(kind === "github-release" ? github.test(feed) : kind === "npm" && npm.test(feed))) {
    throw new Error("invalid release recipe")
  }
  const systems = object(data.systems)
  const assets = Object.fromEntries([...new Set([m.update.system, ...Object.keys(previous?.systems ?? {})])].map(system => {
    const asset = string(object(systems[system]).asset)
    if (kind === "npm" ? !npm.test(asset) : !/^[\w.-]*\{version\}[\w.-]*\/[\w.{}+-]+$/.test(asset)) {
      throw new Error("invalid recipe asset")
    }
    return [system, asset]
  }))
  function url(asset: string, version: string) {
    return kind === "npm"
      ? `https://registry.npmjs.org/${asset}/-/${asset.split("/").at(-1)}-${version}.tgz`
      : `https://github.com/${feed}/releases/download/${asset.replaceAll("{version}", version)}`
  }
  if (previous && Object.entries(assets).some(([system, asset]) => previous.systems[system]?.url !== url(asset, previous.version))) {
    throw new Error("invalid tools.lock.json release provenance")
  }
  return { feed, assets, kind, url }
}

// Publisher metadata only. Admission must independently verify the exact bytes and their eligibility.
export async function select(m: Office, tool: Office["tools"][string], previous: Pin | undefined,
  now: number, get: Metadata, deferred: Array<string>) {
  const id = string(tool.recipe)
  const { feed, assets, kind, url } = recipe(m, id, previous)
  const base = typeof tool.minAgeHours === "number" ? { toolHours: tool.minAgeHours } : m.policy.minimumReleaseAgeHours
  const minimum = Math.max(minimumHours(base), ...Object.keys(tool.floors).map(key => m.policy.ages[key] ?? 0))
  const cutoff = now - minimum * 3_600_000
  if (!Number.isFinite(cutoff)) { throw new Error("invalid release age") }
  if (previous && previous.version !== tool.version) { throw new Error("applied version differs from tools.lock.json") }
  if (tool.hold && !stable.test(tool.hold)) { throw new Error("invalid hold") }
  if (previous && tool.hold === previous.version) { return previous }
  function wanted(version: string) {
    return stable.test(version) && (tool.hold ? version === tool.hold : !previous || Bun.semver.order(version, previous.version) > 0) &&
      Object.values(tool.floors).every(floor => Bun.semver.satisfies(version, ">=" + floor))
  }
  function young(version: string, time: number) {
    if (time <= cutoff) { return false }
    deferred.push(`${id} ${version}: younger than ${minimum}h; eligible from ${new Date(time + minimum * 3_600_000).toISOString()}`)
    return true
  }
  if (kind === "npm") {
    const registry = new Map<string, ReturnType<typeof object>>()
    for (const name of new Set([feed, ...Object.values(assets)])) {
      const pack = object(await get(`https://registry.npmjs.org/${name.replace("/", "%2f")}`))
      if (pack.name !== name) { throw new Error("registry package mismatch") }
      registry.set(name, pack)
    }
    const versions = Object.keys(object(registry.get(feed)?.versions)).filter(wanted).sort((a, b) => Bun.semver.order(b, a))
    for (const version of versions) {
      const times = [...registry.values()].map(pack => string(object(pack.time)[version]))
      const published = times.sort((a, b) => date(b) - date(a))[0]
      if (young(version, date(published))) { continue }
      const systems = Object.fromEntries(Object.entries(assets).map(([system, asset]) => {
        const entry = object(object(registry.get(asset)?.versions)[version])
        const dist = object(entry.dist)
        const hash = string(dist.integrity)
        if (entry.name !== asset || entry.version !== version || dist.tarball !== url(asset, version) || !hash.startsWith("sha512-") || !sri.test(hash)) {
          throw new Error("invalid registry artifact")
        }
        return [system, { url: url(asset, version), hash }]
      }))
      return { version, published, systems }
    }
  } else {
    const template = Object.values(assets)[0].split("/")[0]
    const first = new Set<string>()
    for (let page = 1; ; page++) {
      const releases = list(await releasePage(get, feed, page)).map(object)
      const rows = releases.flatMap(release => {
        const tag = string(release.tag_name)
        const version = tag.match(/\d+\.\d+\.\d+/)?.[0]
        return release.draft === false && release.prerelease === false && version &&
          template.replace("{version}", version) === tag && wanted(version) ? [{ version, release }] : []
      }).sort((a, b) => Bun.semver.order(b.version, a.version))
      for (const { version, release } of rows) {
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
      if (releases.length < pageSize || (!tool.hold && previous && releases.some(r => r.tag_name === template.replace("{version}", previous.version)))) { break }
      if (page === pageLimit) { throw new Error(`no eligible ${id} release found within ${pageLimit} pages (${pageLimit * pageSize} releases)`) }
      const tag = string(releases[0].tag_name)
      if (first.has(tag)) { throw new Error("non-advancing releases") }
      first.add(tag)
    }
  }
  if (!previous || tool.hold) { throw new Error(`no eligible release for ${id} ${tool.hold ?? ""}`) }
  return previous
}
