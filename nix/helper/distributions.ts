import { list, object, parse, string } from "./admission-json.ts"
import { fetchMetadata, metadata, releaseTime } from "./admission-packages.ts"

const hosts = {
  go: "https://dl.google.com/go/",
  helm: "https://get.helm.sh/",
  node: "https://nodejs.org/dist/",
  python: "https://www.python.org/ftp/python/",
  terraform: "https://releases.hashicorp.com/terraform/",
}
type Tool = keyof typeof hosts
const goFeed = "https://go.dev/dl/?mode=json&include=all"
const terraform = "https://api.releases.hashicorp.com/v1/releases/terraform"
const feeds = {
  go: goFeed,
  node: hosts.node + "index.json",
  python: "https://www.python.org/api/v2/downloads/release/?is_published=true",
  helm: "https://api.github.com/repos/helm/helm/releases?per_page=100",
  terraform: terraform + "?limit=20",
}

function supported(id: string): id is Tool {
  return Object.hasOwn(feeds, id)
}

export function distribution(id: string, feed: string): id is Tool {
  return supported(id) && feeds[id] === feed
}

export function versions(id: Tool, data: unknown) {
  return list(data).map(object).flatMap(item => {
    if (id === "python") {
      const match = /^Python (3\.15\.\d+)$/.exec(string(item.name))
      return match && item.is_published === true && item.pre_release === false ? [match[1]] : []
    }
    if (id === "helm") {
      return item.draft === false && item.prerelease === false && string(item.tag_name).startsWith("v")
        ? [string(item.tag_name).slice(1)] : []
    }
    const version = string(item.version)
    if (id === "terraform") { return item.is_prerelease === false ? [version] : [] }
    if (id === "go") { return item.stable === true && version.startsWith("go") ? [version.slice(2)] : [] }
    return version.startsWith("v") && list(item.files).includes("linux-x64") ? [version.slice(1)] : []
  })
}

async function objectTime(url: string, size: unknown) {
  const head = await fetchMetadata(url, "HEAD")
  if (head.status !== 200 || !Number.isSafeInteger(size) || head.headers.get("content-length") !== String(size)) {
    throw new Error("distribution size mismatch")
  }
  return upload(head.headers)
}

function afterDay(day: string) {
  return releaseTime(day + "T00:00:00Z") + 86_400_000
}

function upload(headers: Headers) {
  const date = string(headers.get("last-modified"))
  const time = Date.parse(date)
  if (!Number.isFinite(time) || new Date(time).toUTCString() !== date) { throw new Error("invalid storage timestamp") }
  return time
}

export async function twgChecksum(version: string) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) { throw new Error("invalid TWG version") }
  const response = await fetchMetadata(`https://teamwork-graph.atlassian.com/cli/SHA256SUMS-v${version}`)
  if (response.status !== 200) { throw new Error("missing TWG publisher checksum") }
  const rows = (await response.text()).trim().split(/\r?\n/).map(line => line.split(/\s+/))
    .filter(([, file]) => file === `twg-linux-x64-v${version}`)
  if (rows.length !== 1 || rows[0].length !== 2 || !/^[0-9a-f]{64}$/.test(rows[0][0])) {
    throw new Error("invalid TWG publisher checksum")
  }
  return { hash: rows[0][0], time: upload(response.headers) }
}

// Resolve only documented publisher paths. Read the upload time on the same
// response as the exact checksum, corroborated by the publisher's release feed.
export async function distributionEvidence(id: Tool, version: string) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) { throw new Error("invalid distribution version") }
  const base = hosts[id]
  if (id === "python") {
    const url = `${base}${version}/Python-${version}.tar.xz`
    const release = list(JSON.parse(await metadata(feeds.python))).map(object)
      .find(r => versions("python", [r])[0] === version)
    const key = /^https:\/\/www\.python\.org\/api\/v2\/downloads\/release\/(\d+)\/$/.exec(string(release?.resource_uri))
    if (!key || !release) { throw new Error("missing Python release") }
    const files = await metadata(`https://www.python.org/api/v2/downloads/release_file/?release=${key[1]}`)
    const matches = list(JSON.parse(files)).map(object).filter(f => f.release === key[0] && f.url === url && f.is_source === true)
    const hex = string(matches[0]?.sha256_sum)
    if (matches.length !== 1 || !/^[0-9a-f]{64}$/.test(hex)) { throw new Error("invalid Python source checksum") }
    const published = releaseTime(string(release.release_date))
    return { url, hex, time: Math.max(published, await objectTime(url, matches[0].filesize)) }
  }
  if (id === "go") {
    const name = `go${version}.linux-amd64.tar.gz`
    const url = base + name
    const feed = list(JSON.parse(await metadata(goFeed))).map(object)
    const release = feed.find(r => r.version === `go${version}` && r.stable === true)
    const file = list(release?.files).map(object).find(f => f.filename === name && f.version === `go${version}` &&
      f.kind === "archive" && f.os === "linux" && f.arch === "amd64")
    const hex = string(file?.sha256)
    const history = await metadata("https://go.dev/doc/devel/release")
    const day = [...history.matchAll(/id="go(\d+\.\d+\.\d+)">\s*go\1\s+\(released (\d{4}-\d\d-\d\d)\)/g)]
      .find(match => match[1] === version)?.[2]
    // Go's digest is in the download index. Confirm the exact versioned
    // object and advertised size without retrieving the archive.
    if (!/^[0-9a-f]{64}$/.test(hex) || !day || !file) { throw new Error("Go distribution mismatch") }
    return { url, hex, time: Math.max(afterDay(day), await objectTime(url, file.size)) }
  }
  let url: string
  let sums: string
  let published: number
  if (id === "node") {
    const release = list(JSON.parse(await metadata(feeds.node))).map(object)
      .find(r => r.version === "v" + version && list(r.files).includes("linux-x64"))
    published = afterDay(string(release?.date))
    url = `${base}v${version}/node-v${version}-linux-x64.tar.xz`
    sums = `${base}v${version}/SHASUMS256.txt`
  } else if (id === "helm") {
    const release = parse(await metadata(`https://api.github.com/repos/helm/helm/releases/tags/v${version}`))
    if (release.tag_name !== "v" + version || release.draft !== false || release.prerelease !== false) {
      throw new Error("Helm version mismatch")
    }
    published = releaseTime(string(release.published_at))
    url = `${base}helm-v${version}-linux-amd64.tar.gz`
    sums = url + ".sha256sum"
  } else {
    const release = parse(await metadata(`${terraform}/${version}`))
    url = `${base}${version}/terraform_${version}_linux_amd64.zip`
    sums = `${base}${version}/terraform_${version}_SHA256SUMS`
    if (release.version !== version || release.is_prerelease !== false || release.url_shasums !== sums ||
        !list(release.builds).map(object).some(b => b.os === "linux" && b.arch === "amd64" && b.url === url)) {
      throw new Error("Terraform distribution mismatch")
    }
    published = Math.max(releaseTime(string(release.timestamp_created)), releaseTime(string(release.timestamp_updated)))
  }
  const response = await fetchMetadata(sums)
  if (response.status !== 200) { throw new Error("unavailable publisher checksums") }
  const lines = (await response.text()).trim().split(/\r?\n/).map(line => line.split(/\s+/))
    .filter(([, file]) => file === url.split("/").pop())
  if (lines.length !== 1 || lines[0].length !== 2 || !/^[0-9a-f]{64}$/.test(lines[0][0])) {
    throw new Error("missing or ambiguous publisher checksum")
  }
  return { url, hex: lines[0][0], time: Math.max(published, upload(response.headers)) }
}

export function distributionObserver(url: string, hex: string, version: string) {
  const id = Object.keys(hosts).filter(supported).find(key => url.startsWith(hosts[key]))
  if (!id) { return }
  return Object.assign(async () => {
    const verified = await distributionEvidence(id, version)
    if (url !== verified.url || hex !== verified.hex) { throw new Error("distribution URL or hash mismatch") }
    return new Date(Math.ceil(verified.time / 1000) * 1000).toUTCString()
  }, { metadata: feeds[id], distribution: true })
}
