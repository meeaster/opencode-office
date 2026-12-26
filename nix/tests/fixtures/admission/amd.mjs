// Disposable repository, real native signatures, simulated HTTPS and clock.
import { strict as assert } from "node:assert"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { githubFixture } from "./github.mjs"

const home = process.cwd()
assert.equal(home, "/home/dev")
const read = file => readFileSync(file, "utf8")
const load = file => JSON.parse(read(`/src/nix/policy/${file}.json`))
const save = (file, value) => writeFileSync(file, JSON.stringify(value))
const base = "https://repo.radeon.com/rocm/apt/7.2.4/"
const dist = base + "dists/noble/"
const policy = load("amd")
const pins = Object.values(load("releases")).filter(p => p.url.startsWith(base))
assert.equal(pins.length, 6)
const stateDir = join(home, "fixture-state")
const ledger = join(stateDir, "admission/first-seen.json")
const dated = text => "Date: Tue, 01 Jan 2030 00:00:00 UTC\n" + text
const start = Date.parse("2030-01-01T00:00:00Z")
const boundary = start + 72 * 3_600_000
const scenario = process.argv[2]
if (scenario) {
  Date.now = () => Number(process.argv[3])
  const calls = []
  globalThis.fetch = async (url, init) => {
    assert.equal(init.redirect, "error")
    const github = githubFixture(url)
    if (github) { return github }
    calls.push([init.method, url])
    const file = {
      "https://repo.radeon.com/rocm/rocm.gpg.key": scenario === "rotation" ? "wrong.asc" : scenario === "bundle" ? "bundle.asc" : "keys.asc",
      [dist + "InRelease"]: "InRelease",
      [dist + "main/binary-amd64/Packages"]: "Packages",
    }[url]
    const pin = pins.find(p => p.url === url)
    assert.ok(file || pin, `unexpected candidate URL ${url}`)
    assert.equal(init.method, file ? "GET" : "HEAD")
    const size = pin && policy.packages[url.split("/").at(-2)].size
    const response = file ? new Response(read(file)) : new Response(null, {
      status: scenario === "redirect" ? 302 : 200,
      headers: { "content-length": scenario === "length" ? "1" : size },
    })
    return Object.defineProperty(response, "url", { value: url })
  }
  const { default: admit } = await import(join(home, "helper/commands/policy.ts"))
  await admit({
    stateDir, gitEvidence: load("git"), releases: load("releases"),
    policy: { minimumReleaseAgeHours: 72, ages: {}, sources: {
      releases: [base], flakes: ["github:NixOS/nixpkgs", "github:nix-community/home-manager"],
    } },
  }, ["admit", "candidate", "--json"])
  save("calls", calls)
} else {
  const fixture = { ...policy, fingerprint: read("fingerprint").trim() }
  const [first] = pins
  const index = pins.map(p => {
    const name = p.url.split("/").at(-2)
    const { version, size } = policy.packages[name]
    return `Package: ${name}\nVersion: ${version}\nArchitecture: amd64\nFilename: ${p.url.slice(base.length)}\nSize: ${size}\nSHA256: ${p.hash}\n`
  }).join("\n")
  function sign(data = index, change = text => text, signer = "signer") {
    writeFileSync("Packages", data)
    const digest = createHash("sha256").update(data).digest("hex")
    const release = `Origin: repo.radeon.com
Suite: noble
Codename: noble
Version: 7.2.4
Architectures: amd64
Components: main proprietary
SHA256:
 ${digest} ${Buffer.byteLength(data)} main/binary-amd64/Packages
`
    const child = globalThis.Bun.spawnSync(["./gnupg/bin/gpg", "--batch", "--yes", "--local-user", `<${signer}@example.invalid>`,
      "--output", "InRelease", "--clearsign"], { stdin: Buffer.from(change(release)) })
    assert.ok(child.success, child.stderr.toString())
  }
  function run(name, clock = start, expected = false) {
    const child = globalThis.Bun.spawnSync([process.execPath, "--no-install", import.meta.path, name, String(clock)])
    assert.equal(child.exitCode, expected ? 0 : 1, child.stderr.toString() + child.stdout.toString())
    const report = JSON.parse(child.stdout.toString())
    assert.equal(report.ok, expected)
    const rows = report.paths.filter(p => p.path.startsWith(base))
    assert.equal(rows.length, 6, JSON.stringify(report.reasons))
    return rows
  }
  function reject(name, reason) {
    rmSync(stateDir, { recursive: true, force: true })
    const rows = run(name)
    assert.match(rows[0].evidence.blocked ?? "", reason, JSON.stringify(rows[0]))
    assert.ok(!existsSync(ledger) || !Object.hasOwn(JSON.parse(read(ledger)), `${first.url}#sha256=${first.hash}`))
  }
  mkdirSync("candidate/nix/policy", { recursive: true })
  save("candidate/nix/policy/releases.json", Object.fromEntries(pins.map(p => [p.url, { ...p, metadata: "https://untrusted.invalid/key" }])))
  assert.equal(policy.fingerprint, "CA8BB4727A47B4D09B4EE8969386B48A1A693C5C")
  save("policy/amd.json", { ...policy, officialKeyUrl: "https://untrusted.invalid/key" })
  mkdirSync(join(stateDir, "admission"), { recursive: true })
  save(ledger, { [`${first.url}#sha256=${first.hash}`]: { kind: "first-seen", metadata: first.url, time: "2001-01-01T00:00:00Z" } })
  assert.ok(run("untrusted").every(row => row.evidence.blocked.includes("unapproved AMD key source")))
  assert.deepEqual(JSON.parse(read("calls")), [])
  process.stdout.write("PASS: unapproved key source refuses even a hand-written old record, without network\n")
  save("policy/amd.json", fixture)
  sign(index, dated)
  assert.ok(run("young", boundary - 1).every(r => !r.classes.includes("age")))
  rmSync(stateDir, { recursive: true, force: true })
  assert.ok(run("published", boundary, true).every(r => r.evidence.kind === "upstream-publication" &&
    r.evidence.metadata === dist + "InRelease" && r.evidence.time === new Date(start).toISOString()))
  writeFileSync("InRelease", read("InRelease").replace("2030", "2029"))
  assert.ok(run("changed date", boundary).every(r => r.evidence.blocked?.includes("OpenPGP")))
  sign(index, text => dated(text).replace("01 Jan", "32 Jan"))
  reject("invalid date", /invalid publication date/)
  process.stdout.write("PASS: signed AMD date bound to six pins at 72h, young, altered and invalid dates refused\n")
  sign()
  reject("bundle", /signing key mismatch/)
  sign(index, undefined, "wrong")
  reject("rotation", /signing key mismatch/)
  reject("wrong signer", /OpenPGP/)
  sign()
  writeFileSync("InRelease", read("InRelease").replace("noble", "bogus"))
  reject("tampered", /OpenPGP/)
  for (const field of ["Origin", "Suite", "Codename", "Version"]) {
    sign(index, text => text.replace(`${field}: `, `${field}: wrong`))
    reject(field, /release identity/)
  }
  sign()
  writeFileSync("Packages", "!" + index.slice(1))
  reject("hash", /index hash or size/)
  sign(index, text => text.replace(` ${index.length} `, " 1 "))
  reject("size", /index hash or size/)
  process.stdout.write("PASS: additional key, rotated key with matching signature, wrong signer, tampering, release identity and index bytes refused\n")
  for (const field of ["Package", "Version", "Architecture", "Filename", "Size", "SHA256"]) {
    sign(index.replace(`${field}: `, `${field}: wrong`))
    reject(field, /stanza/)
  }
  sign(index + "\n" + index)
  reject("duplicate", /stanza/)
  sign()
  reject("redirect", /endpoint/)
  reject("length", /artifact size/)
  process.stdout.write("PASS: six stanza fields, duplicate, redirect and mismatched HEAD size refused\n")
  rmSync(stateDir, { recursive: true, force: true })
  for (const clock of [start, boundary - 1, boundary]) {
    const rows = run("valid", clock, clock === boundary)
    assert.ok(rows.every(r => r.evidence.time === new Date(start).toISOString() &&
      (clock === boundary ? r.classes.includes("age") : r.evidence.eligibleFrom === new Date(boundary).toISOString() && !r.classes.includes("age"))))
    if (clock === start) {
      const calls = JSON.parse(read("calls"))
      assert.equal(calls.length, 9)
      assert.deepEqual(calls.slice(3), pins.map(p => ["HEAD", p.url]))
      assert.equal(Object.keys(JSON.parse(read(ledger))).length, 6)
    }
  }
  const rotated = run("rotation", boundary)
  assert.ok(rotated.every(row => row.evidence.blocked?.includes("signing key mismatch")))
  process.stdout.write("PASS: rotation refused even after all six fixture observations mature\n")
  process.stdout.write("PASS: fixture clock 72h−1ms/72h; one signed snapshot, six exact HEADs and clocks, candidate link ignored\n")
}
