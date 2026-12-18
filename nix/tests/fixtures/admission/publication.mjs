// Simulated HTTPS and clock; the real image gate and runtime share only a disposable state directory.
import { strict as assert } from "node:assert"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { admitImage, observeImage } from "../../../helper/admission-images.ts"
import { archiveAuthority } from "../../../helper/admission-publication.ts"

const stateDir = mkdtempSync(join(tmpdir(), "publication-"))
const digest = "sha256:" + "a".repeat(64)
const image = `docker.io/example/tool:v1@${digest}`
const hub = "https://hub.docker.com/v2/namespaces/example/repositories/tool/tags/v1"
const m = {
  stateDir, policy: { minimumReleaseAgeHours: 72, sources: { registries: ["docker.io"] } },
  imageLedger: { [image]: { metadata: "https://example.invalid/spoof", releaseDate: "2000-01-01T00:00:00Z" } },
}
const first = Date.parse("2030-01-01T00:00:00Z")
const wait = 72 * 3_600_000
let now = first
let publication
let served = "sha256:" + "b".repeat(64)
const requests = []
Date.now = () => now
globalThis.fetch = async (url, init) => {
  requests.push(url)
  if (url === hub) { return publication ? Response.json(publication) : new Response(null, { status: 404 }) }
  if (url === "https://auth.docker.io/token?service=registry.docker.io&scope=repository:example/tool:pull") {
    return Response.json({ token: "fixture" })
  }
  assert.equal(url, `https://registry-1.docker.io/v2/example/tool/manifests/${digest}`)
  assert.equal(init.method, "HEAD")
  return new Response(null, { headers: { "Docker-Content-Digest": served } })
}
try {
  await assert.rejects(observeImage(m, image, false), /did not confirm/)
  assert.throws(() => admitImage(m, image), /missing registry/)
  served = digest
  await assert.rejects(observeImage(m, image, false), /younger/)
  now += wait - 1
  await assert.rejects(observeImage(m, image, false), /younger/)
  now++
  assert.equal((await observeImage(m, image, false)).kind, "first-seen")
  publication = { name: "v1", digest, tag_last_pushed: "2030-01-01T00:00:00.000001Z" }
  await assert.rejects(observeImage(m, image, false), /younger/)
  now++
  assert.equal(admitImage(m, image).kind, "upstream-publication")
  publication.tag_last_pushed = new Date(now).toISOString()
  await assert.rejects(observeImage(m, image, false), /younger/)
  publication = undefined
  await assert.rejects(observeImage(m, image, false), /younger/)
  assert.throws(() => admitImage(m, image), /younger/)
  now += wait
  publication = { name: "v1", digest: served.replace("aaa", "bbb"), images: [{ digest }], tag_last_pushed: new Date(first).toISOString() }
  await assert.rejects(observeImage(m, image, false), /index digest mismatch/)
  assert.throws(() => admitImage(m, image), /conflicting/)
  publication.digest = digest
  await assert.rejects(observeImage(m, image, false), /moved backwards/)
  assert.ok(requests.includes(hub))
} finally { rmSync(stateDir, { recursive: true, force: true }) }

const hash = digest.slice(7)
const url = "https://static.rust-lang.org/dist/2026-11-27/cargo-1.100.1-x86_64-unknown-linux-gnu.tar.xz"
const rust = archiveAuthority(url, hash, "1.100.1")
const toml = `manifest-version = "2"
date = "2026-11-27"
[pkg.cargo.target.x86_64-unknown-linux-gnu]
available = true
xz_url = "${url}"
xz_hash = "${hash}"`
const headers = { "last-modified": "Fri, 27 Nov 2026 19:30:51 GMT", "x-amz-version-id": "fixture" }
assert.equal(await rust.published(new Response(toml)), undefined)
assert.equal(await rust.published(new Response(toml, { headers })), "2026-11-28T00:00:00.000Z")
for (const changed of [toml.replace(hash, "b".repeat(64)), toml.replace(url, url + ".other")]) {
  await assert.rejects(rust.published(new Response(changed, { headers })), /manifest mismatch/)
}
const path = `/release/browse/files/${hash}/fixture.tgz`
const browse = archiveAuthority("https://anoma.ly" + path, hash, "0.4.0")
const target = { url: path, sha256: hash }
const release = { version: "0.5.1", targets: { "linux-x64-baseline-musl": target } }
const published_at = "2026-12-09T12:43:15Z"
const stable = () => Response.json({ schema: 1, app: "browse", artifact: "cli", channel: "stable", published_at, release })
assert.equal(await browse.published(stable()), undefined)
release.version = "0.4.0"
assert.equal(await browse.published(stable()), published_at)
target.sha256 = "b".repeat(64)
await assert.rejects(browse.published(stable()), /artifact mismatch/)
process.stdout.write("PASS: fixture publication, exact digest, fallback, runtime and 72-hour boundary\n")