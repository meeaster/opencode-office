import { strict as assert } from "node:assert"
import { chmodSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { age, artifact, screen, covered } from "../../../helper/admission-packages.ts"
import { gitAge, observeExact } from "../../../helper/admission-git.ts"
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
  return JSON.stringify({ status:"behind", merge_base_commit:{sha:rev}, sha: rev, commit: { author: { date: "2001-01-01" }, committer: { date: "2001-01-01" } } })
}
await assert.rejects(gitAge(m, "github:unapproved/code", rev, true, false, now, publication), /unapproved/)
assert.equal(queries, 0)
await assert.rejects(gitAge(m, "github:fixture/code", rev, true, false, now, publication), /younger/)
await assert.rejects(gitAge(m, "github:fixture/code", rev, true, false, now + 72 * hours - 60_000, publication), /younger/)
assert.equal((await gitAge(m, "github:fixture/code", rev, true, false, now + 72 * hours, publication)).kind, "first-seen")
assert.equal(queries, 3)
const fork = async (url: string) => JSON.stringify(url.includes("/compare/")
  ? { status: "diverged", merge_base_commit: { sha: "b".repeat(40) } }
  : { sha: rev, repository: { full_name: "fixture/code" }, head_sha: rev, created_at: iso(now) })
await assert.rejects(gitAge(m, "github:fixture/code", rev, true, false, now + 72 * hours, fork), /not reachable/)
const event = {kind:"forge-event" as const, time:iso(now), metadata:"https://api.github.com/repos/fixture/code/actions/runs/1"}
const withEvent = {...m, gitEvidence:{["github:fixture/code/"+rev]:event}}
await assert.rejects(gitAge(withEvent, "github:fixture/code", rev, true, true, now + 72 * hours, fork), /not reachable/)
await assert.rejects(gitAge({...m,gitEvidence:{["github:fixture/code/"+rev]:{...event,metadata:"https://api.github.com/repos/fixture/code/pulls/1"}}},
  "github:fixture/code", rev, true, true, now + 72 * hours, async () => JSON.stringify({
    merge_commit_sha:rev, merged_at:event.time, base:{repo:{full_name:"other/code"}}
  })), /forge event mismatch/)
process.stdout.write("PASS: fork-only SHA and Actions event refused; other base repository merge refused\n")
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
  stateDir: process.cwd(),
  policy: { minimumReleaseAgeHours: 72, sources: { registries: ["example.invalid"] } },
  imageLedger: { [image]: { metadata: "https://example.invalid/releases", releaseDate: iso(now - 72 * hours) } },
}
assert.throws(() => admitImage(images, image, now), /declared-unverified/)
observeExact(images.stateDir, image, "https://example.invalid/v2/worker/manifests/sha256:"+"0".repeat(64), now - 72 * hours)
admitImage(images, image, now)
assert.throws(() => admitImage(images, image.replace(/0$/, "1"), now), /unadmitted/)
process.stdout.write("PASS: fixture observations: OCI registry and exact digest age\n")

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
  const receipt = { ...pin, sfw: "1.16.0", verdict: "allowed" as const, releaseDate: iso(now), admitted: iso(now) }
  const ledger = { [pin.url]: receipt }
  covered(pin, ledger, 0, now)
  assert.throws(() => covered(pin, ledger, 96, now + 96 * hours - 1), /younger/)
  covered(pin, ledger, 96, now + 96 * hours)
  assert.throws(() => covered(pin, { [pin.url]: { ...receipt, admitted: iso(now - 1) } }, 0, now), /future/)
  process.stdout.write("PASS: simulated zero-wait receipt matures for a stricter consumer; screening before publication refused\n")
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
