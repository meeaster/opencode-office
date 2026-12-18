// Simulated registry and gh api; no credentials or network.
import { which } from "bun"
import { strict as assert } from "node:assert"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { admitImage, observeImage } from "../../../helper/admission-images.ts"

const fixture = process.env.FIXTURE
const stateDir = join(fixture, "state")
const digest = "sha256:" + "a".repeat(64)
const wait = 72 * 3_600_000
let now = Date.parse("2030-01-04T00:00:00Z")
Date.now = () => now
const mature = { name: digest, created_at: new Date(now - wait).toISOString() }
const other = { ...mature, name: "sha256:" + "b".repeat(64), tags: [digest] }
const m = {
  stateDir, policy: { minimumReleaseAgeHours: 72, sources: { registries: ["ghcr.io"] } },
  imageLedger: {},
}
function pin(pkg) {
  const image = `ghcr.io/example/${pkg}@${digest}`
  m.imageLedger[image] = { metadata: "https://example.invalid", releaseDate: mature.created_at }
  return image
}
globalThis.fetch = async (url, init) => {
  if (url.startsWith("https://ghcr.io/token?")) { return Response.json({ token: "fixture" }) }
  assert.equal(init.method, "HEAD")
  assert.ok(url.startsWith("https://ghcr.io/v2/example/") && url.endsWith(`/manifests/${digest}`))
  return new Response(null, { headers: { "Docker-Content-Digest": digest } })
}

const gh = join(fixture, "gh")
writeFileSync(gh, `#!${which("bash")}
set -eu
echo "$*" >>"$FIXTURE/log"
case "$4" in
*/orgs/example/packages/container/one/versions?per_page=100\\&page=1) cat "$FIXTURE/match" ;;
*/orgs/example/packages/container/team%2Ftwo/versions?per_page=100\\&page=1) echo 'HTTP 404' >&2; exit 1 ;;
*/users/example/packages/container/team%2Ftwo/versions?per_page=100\\&page=1) cat "$FIXTURE/full" ;;
*/users/example/packages/container/team%2Ftwo/versions?per_page=100\\&page=2) cat "$FIXTURE/match" ;;
*/missing/*) cat "$FIXTURE/other" ;;
*) echo 'HTTP 403' >&2; exit 1 ;;
esac
`, { mode: 0o700 })
assert.equal(which("gh"), gh)
const put = (file, value) => writeFileSync(join(fixture, file), JSON.stringify(value))
put("match", [other, mature])
put("full", Array.from({ length: 100 }, () => ({ ...other })))
put("other", [other])
const one = pin("one")
const two = pin("team/two")
const org = "https://api.github.com/orgs/example/packages/container/one/versions"
const user = "https://api.github.com/users/example/packages/container/team%2Ftwo/versions"
assert.equal((await observeImage(m, one, false)).metadata, org)
assert.equal((await observeImage(m, two, false)).metadata, user)
assert.equal(admitImage(m, two).kind, "upstream-publication")
assert.deepEqual(readFileSync(join(fixture, "log"), "utf8").trim().split("\n"), [
  org, user.replace("/users/", "/orgs/"), user, user,
].map((url, i) => `api --hostname github.com ${url}?per_page=100&page=${i === 3 ? 2 : 1}`))
const fallback = [pin("missing"), pin("denied")]
for (const image of fallback) { await assert.rejects(observeImage(m, image, false), /younger/) }
now += wait
for (const image of fallback) { assert.equal(admitImage(m, image).kind, "first-seen") }
put("match", [{ name: digest, created_at: new Date(now - wait + 1).toISOString() }])
await assert.rejects(observeImage(m, one, false), /younger/)
assert.throws(() => admitImage(m, one), /younger/)
now++
assert.equal(admitImage(m, one).kind, "upstream-publication")
process.stdout.write("PASS: simulated GHCR org/user pagination, digest, fallback and publication age\n")
