import { strict as assert } from "node:assert"
import { chmodSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { age, artifact, screen, covered } from "../../../helper/admission-packages.ts"
import { gitAge } from "../../../helper/admission-git.ts"
import { admitImage } from "../../../helper/admission-images.ts"

const now = Date.parse("2026-12-15T12:00:00Z")
const hours = 3_600_000
const iso = (ms: number) => new Date(ms).toISOString()
age(iso(now - 72 * hours), 72, now)
assert.throws(() => age(iso(now - 72 * hours + 60_000), 72, now), /younger/)
assert.throws(() => age("", 72, now), /missing/)
assert.throws(() => age(iso(now + 1), 72, now), /future/)
process.stdout.write("PASS: 71h59 rejected, 72 accepted; missing and future refused\n")

const m = { stateDir: process.cwd(), policy: { minimumReleaseAgeHours: 72, sources: { flakes: ["github:fixture/code"] } }, gitEvidence: {} }
const rev = "a".repeat(40)
let queries = 0
const publication = async () => {
  queries++
  return JSON.stringify({ sha: rev, commit: { author: { date: "2001-01-01" }, committer: { date: "2001-01-01" } } })
}
await assert.rejects(gitAge(m, "github:unapproved/code", rev, true, false, now, publication), /unapproved/)
assert.equal(queries, 0)
await assert.rejects(gitAge(m, "github:fixture/code", rev, true, false, now, publication), /younger/)
await assert.rejects(gitAge(m, "github:fixture/code", rev, true, false, now + 72 * hours - 60_000, publication), /younger/)
assert.equal((await gitAge(m, "github:fixture/code", rev, true, false, now + 72 * hours, publication)).kind, "first-seen")
assert.equal(queries, 1)
process.stdout.write("PASS: fresh backdated commit deferred until first observation plus 72 hours\n")

const local = "file://" + join(process.cwd(), "fixture")
const commit = process.env.BACKDATED
assert.ok(commit)
m.policy.sources.flakes.push(local)
await assert.rejects(gitAge(m, local, commit, true, false, now), /younger/)
await assert.rejects(gitAge(m, local, commit, false, false, now + 72 * hours - 60_000), /younger/)
assert.equal((await gitAge(m, local, commit, false, false, now + 72 * hours)).time, iso(now))
process.stdout.write("PASS: real local Git commit backdated to 2001 waits 72 hours from observation\n")

const image = `example.invalid/worker@sha256:${"0".repeat(64)}`
const images = {
  policy: { minimumReleaseAgeHours: 72, sources: { registries: ["example.invalid"] } },
  imageLedger: { [image]: { metadata: "https://example.invalid/releases", releaseDate: iso(now - 72 * hours) } },
}
admitImage(images, image, now)
assert.throws(() => admitImage(images, image.replace(/0$/, "1"), now), /unadmitted/)
process.stdout.write("PASS: OCI registry and exact digest age\n")

const bin = join(process.cwd(), "bin")
mkdirSync(bin)
const archive = "fixture"
const pin = artifact("npm", "fixture", "1.0.0", "sha512-" + new Bun.CryptoHasher("sha512").update(archive).digest("base64"))
let downloads = 0
let metadata = 0
let published = "2020-01-01T00:00:00Z"
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
  if (new URL(req.url).pathname === "/archive") { downloads++; return new Response(archive) }
  metadata++
  return Response.json({ versions: { "1.0.0": { dist: { integrity: pin.integrity, tarball: pin.url } } },
    time: { "1.0.0": published } })
} })
const query = async () => (await fetch(server.url)).text()
const sfw = join(bin, "sfw")
function firewall(mode: string) {
  writeFileSync(sfw, `#!${Bun.which("bash")}
if [[ $1 == --version ]]; then echo 'Socket Firewall Free, version 1.16.0'; exit; fi
[[ ! -e $npm_config_cache && ! -e $HOME/.npm && ! -e $CARGO_HOME ]] || exit 2
echo 'Protected by Socket Firewall'
${mode}
`)
  chmodSync(sfw, 0o755)
}
try {
  mkdirSync(".npm", { recursive: true })
  writeFileSync(".npm/archive", archive)
  assert.throws(() => covered(pin, {}, 72, now), /missing/)
  await assert.rejects(screen([pin], bin, 72, query))
  firewall("echo blocked >&2; exit 1")
  await assert.rejects(screen([pin], bin, 72, query), /blocked/)
  firewall("echo outage >&2; exit 0")
  await assert.rejects(screen([pin], bin, 72, query), /outage/)
  firewall("exit 0")
  await assert.rejects(screen([pin], bin, 72, query))
  assert.equal(downloads, 0)
  assert.equal(metadata, 4)
  firewall("echo invoked > " + join(process.cwd(), "invoked") + "; exit 1")
  for (const t of ["", iso(Date.now() + hours), iso(Date.now() - 72 * hours + 60_000)]) {
    published = t
    await assert.rejects(screen([pin], bin, 72, query), /nonempty|future|younger/)
  }
  assert.equal(await Bun.file("invoked").exists(), false)
  assert.equal(metadata, 7)
  assert.equal(downloads, 0)
  process.stdout.write("PASS: missing, future and 71h59m registry times reject before sfw or package downloads\n")
  process.stdout.write("PASS: fixture registry, missing sfw, refusal, reported outage and warm cache: zero artifact requests\n")
} finally { await server.stop() }
