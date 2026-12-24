import { list, object, string } from "./admission-json.ts"
import { fetchMetadata, releaseTime } from "./admission-packages.ts"

export const rustFeed = "https://api.github.com/repos/rust-lang/rust/releases?per_page=100"

export function rustVersions(data: unknown) {
  return list(data).map(object).flatMap(r => r.prerelease === false && r.draft === false ? [string(r.tag_name)] : [])
}

export function rustURL(template: string, day: string, version: string) {
  return template.replace("{date}", day).replace("{version}", version)
}

// The six files are one toolchain. Never mix revisions or drop the Windows target.
export async function rustRelease(version: string, assets: Array<string>) {
  const response = await fetchMetadata(`https://static.rust-lang.org/dist/channel-rust-${version}.toml`)
  const id = response.headers.get("x-amz-version-id")
  const modified = string(response.headers.get("last-modified"))
  const date = new Date(modified)
  const manifest = object(Bun.TOML.parse(await response.text()))
  const day = string(manifest.date)
  if (!response.ok || !id || id === "null" || date.toUTCString() !== modified || date.toISOString().slice(0, 10) !== day ||
      manifest["manifest-version"] !== "2") { throw new Error("invalid Rust distribution manifest or upload time") }
  const published = day + "T23:59:59Z"
  const files = assets.map(asset => {
    const url = rustURL(asset, day, version)
    const match = /\/(rustc|rust-std|cargo|clippy|rustfmt)-\d+\.\d+\.\d+-([\w-]+)\.tar\.xz$/.exec(url)
    if (!match) { throw new Error("unknown Rust component") }
    const [, name, target] = match
    const key = ["clippy","rustfmt"].includes(name) ? name + "-preview" : name
    const entry = object(object(object(object(manifest.pkg)[key]).target)[target])
    const hex = string(entry.xz_hash)
    if (entry.available !== true || entry.xz_url !== url || !/^[0-9a-f]{64}$/.test(hex)) {
      throw new Error("Rust component mismatch")
    }
    return { url, hash: "sha256-" + Buffer.from(hex, "hex").toString("base64") }
  })
  return { published, time: releaseTime(published) + 1000, files }
}
