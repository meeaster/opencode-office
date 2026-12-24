import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { list, object, parse, string } from "./admission-json.ts"
import { Withdrawn, age, releaseTime, retryReason } from "./admission-packages.ts"
import type { Age } from "./admission-packages.ts"
import { atomic } from "./commands/secrets.ts"

type HttpAuthority = { metadata: string; published: (response: Response) => Promise<string | undefined> }

type VerifiedAuthority = { distribution?: boolean; metadata: string; confirm: () => Promise<void | string> }
type Authority = HttpAuthority | VerifiedAuthority | { endpoints: Array<string>; digest: string }

function timestamp(value: unknown) {
  return value === undefined || value === null ? undefined : string(value)
}

export function archiveAuthority(url: string, hex: string, version: string): HttpAuthority | undefined {
  const rust = /^https:\/\/static\.rust-lang\.org\/dist\/(\d{4}-\d\d-\d\d)\/(cargo|clippy|rust-std|rustc|rustfmt)-(\d+\.\d+\.\d+)-([\w-]+)\.tar\.xz$/.exec(url)
  if (rust) {
    const [, day, component, release, target] = rust
    if (release !== version) { throw new Error("Rust version mismatch") }
    const pkg = ["clippy", "rustfmt"].includes(component) ? component + "-preview" : component
    return {
      metadata: `https://static.rust-lang.org/dist/channel-rust-${version}.toml`,
      async published(response) {
        const manifest = object(Bun.TOML.parse(await response.text()))
        const entry = object(object(object(object(manifest.pkg)[pkg]).target)[target])
        if (manifest["manifest-version"] !== "2" || manifest.date !== day || entry.available !== true ||
            entry.xz_url !== url || entry.xz_hash !== hex) { throw new Error("Rust distribution manifest mismatch") }
        // Corroborate the release day with storage-managed time on this very manifest.
        const modified = response.headers.get("last-modified")
        const id = response.headers.get("x-amz-version-id")
        if (!id || id === "null" || !modified) { return }
        const uploaded = new Date(modified)
        if (uploaded.toUTCString() !== modified || uploaded.toISOString().slice(0, 10) !== day) {
          throw new Error("Rust publication day mismatch")
        }
        return new Date(Date.parse(day + "T00:00:00Z") + 86_400_000).toISOString()
      },
    }
  }
  if (url.startsWith(`https://anoma.ly/release/browse/files/${hex}/`)) {
    return {
      metadata: "https://anoma.ly/release/browse/cli/stable.json",
      async published(response) {
        const feed = parse(await response.text())
        const release = object(feed.release)
        if (feed.schema !== 1 || feed.app !== "browse" || feed.artifact !== "cli" || feed.channel !== "stable") {
          throw new Error("unexpected Browse channel")
        }
        if (string(release.version) !== version) { return }
        const target = object(object(release.targets)["linux-x64-baseline-musl"])
        if (target.url !== new URL(url).pathname || target.sha256 !== hex) { throw new Error("Browse artifact mismatch") }
        return timestamp(feed.published_at)
      },
    }
  }
}

function githubPublication(endpoints: Array<string>, digest: string) {
  const gh = Bun.which("gh")
  if (!gh) { return }
  for (const metadata of endpoints) {
    for (let page = 1; ; page++) {
      const endpoint = `${metadata}?per_page=100&page=${page}`
      const result = Bun.spawnSync([gh, "api", "--hostname", "github.com", endpoint],
        { timeout: 30_000, stderr: "pipe" })
      if (!result.success) {
        if (/HTTP (401|403)/.test(result.stderr.toString())) {
          process.stderr.write("GHCR publication unavailable; check gh auth login and gh auth refresh -s read:packages\n")
          return
        }
        if (page === 1 && /HTTP 404/.test(result.stderr.toString())) { break }
        return
      }
      const versions = list(JSON.parse(result.stdout.toString()))
      for (const value of versions) {
        const version = object(value)
        if (version.name === digest) { return { metadata, published: string(version.created_at) } }
      }
      if (versions.length < 100) { break }
    }
  }
}

export function imageAuthority(image: string, name: string, digest: string): Authority | undefined {
  if (image.startsWith("ghcr.io/")) {
    const [owner, ...parts] = name.split("/")
    if (!parts.length) { return }
    const path = `${owner}/packages/container/${encodeURIComponent(parts.join("/"))}/versions`
    return {
      endpoints: ["orgs", "users"].map(scope => `https://api.github.com/${scope}/${path}`),
      digest,
    }
  }
  const tag = /^docker\.io\/[^/:]+\/[^/:]+:([\w.-]+)@/.exec(image)?.[1]
  if (!tag || tag === "." || tag === "..") { return }
  const [namespace, repo] = name.split("/")
  return {
    metadata: `https://hub.docker.com/v2/namespaces/${namespace}/repositories/${repo}/tags/${tag}`,
    async published(response) {
      const record = parse(await response.text())
      if (record.name !== tag || record.digest !== digest) { throw new Error("Docker Hub index digest mismatch") }
      return timestamp(record.tag_last_pushed)
    },
  }
}

function receipt(state: string, key: string) {
  return join(state, "admission", "publications", createHash("sha256").update(key).digest("hex"))
}

function previous(state: string, key: string, authority: Authority) {
  const file = receipt(state, key)
  if (!existsSync(file)) { return }
  const record = parse(readFileSync(file, "utf8"))
  const endpoints = "endpoints" in authority ? authority.endpoints : [authority.metadata]
  if (record.key !== key || !endpoints.includes(string(record.metadata))) { throw new Error("publication identity mismatch") }
  return record
}

async function httpPublication(authority: HttpAuthority) {
  const response = await fetch(authority.metadata, { redirect: "manual", signal: AbortSignal.timeout(30_000) }).catch(() => undefined)
  if (!response || response.status === 404 || response.status === 429 || response.status >= 500) { return }
  if (response.status !== 200) { throw new Error(`publication HTTP ${response.status}`) }
  return { metadata: authority.metadata, published: await authority.published(response) }
}

// Read the date from the same response whose bytes the observer authenticated.
async function verifiedPublication(authority: VerifiedAuthority) {
  const value = await authority.confirm()
  if (value === undefined) { return }
  const date = new Date(value)
  if (!Number.isFinite(date.getTime()) || date.toUTCString() !== value) {
    throw new Error("invalid publication date")
  }
  return { metadata: authority.metadata, published: date.toISOString() }
}

// Admission refreshes even when a first-seen clock has matured. Persist refusals
// too: offline runtime checks must not silently fall back after a newer push.
export async function refreshPublication(state: string, key: string, authority: Authority) {
  const old = previous(state, key, authority)
  let metadata = old?.metadata ?? ("endpoints" in authority ? authority.endpoints[0] : authority.metadata)
  const save = (time: unknown, blocked: boolean) => atomic(receipt(state, key),
    JSON.stringify({ key, metadata, time: time ?? null, blocked }))
  try {
    const result = "endpoints" in authority ? githubPublication(authority.endpoints, authority.digest) :
      "confirm" in authority ? await verifiedPublication(authority) : await httpPublication(authority)
    if (result?.published === undefined) {
      if ("confirm" in authority && old) { throw new Error("missing publication date") }
      return
    }
    metadata = result.metadata
    const { published } = result
    // Hub reports sub-millisecond precision. Never round publication down.
    const extra = /\.\d{3}\d*[1-9]\d*Z$/.test(published) ? 1 : 0
    const time = new Date(releaseTime(published) + extra).toISOString()
    if (old?.time && releaseTime(string(old.time)) > Date.parse(time)) { throw new Error("publication time moved backwards") }
    save(time, false)
  } catch (error) {
    // Only distribution observers distinguish a temporary outage from conflicting evidence.
    if (Withdrawn.is(error) || "confirm" in authority && authority.distribution && retryReason(error)) { throw error }
    save(old?.time, true)
    throw error
  }
}

export function publicationAge(state: string, key: string, authority: Authority, hours: Age, now: number) {
  const record = previous(state, key, authority)
  if (!record) { return }
  if (record.blocked !== false) { throw new Error("conflicting publication evidence") }
  const time = string(record.time)
  age(time, hours, now)
  return { kind: "upstream-publication", metadata: string(record.metadata), time, key }
}
