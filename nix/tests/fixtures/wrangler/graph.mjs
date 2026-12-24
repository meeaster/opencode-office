// Simulated registry records only. Never fetch or install a package.
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { TooYoung } from "../../../helper/admission-packages.ts"
import { lockText, readPins, select } from "../../../helper/update-tools.ts"
import { lockedRequest } from "../../../helper/admission-stage.ts"
import { verifyWrangler, wranglerGraph, wranglerPackages, wranglerRequests } from "../../../helper/wrangler.ts"

const now = Date.now()
const ago = hours => new Date(now - hours * 3_600_000).toISOString()
const packs = new Map()
const registry = "https://registry.npmjs.org/"
function publish(name, version, fields = {}, hours = 120) {
  const pack = packs.get(name) ?? { name, versions: {}, time: {} }
  packs.set(name, pack)
  pack.versions[version] = {
    ...fields, name, version,
    dist: {
      integrity: "sha512-" + Buffer.alloc(64, packs.size).toString("base64"),
      tarball: `${registry}${name}/-/${name.split("/").pop()}-${version}.tgz`,
    },
  }
  pack.time[version] = ago(hours)
  return pack
}
const stable = "1.0.0"
const version = "4.176.0"
const dependencies = { esbuild: stable, workerd: stable, sharp: stable, unenv: "2.0.0-rc.24" }
const root = publish("wrangler", version, { dependencies }, 1)
publish("unenv", dependencies.unenv, { dependencies: { pathe: "^2.0.0" } })
publish("pathe", "2.0.0")
publish("pathe", "2.1.0", {}, 84)
for (const [name, binary] of [["esbuild", "@esbuild/linux-x64"], ["workerd", "@cloudflare/workerd-linux-64"], ["sharp", "@img/sharp-linux-x64"]]) {
  publish(name, stable, { optionalDependencies: { [binary]: stable } })
  publish(binary, stable, { os: ["linux"], cpu: ["x64"] })
}
const vips = "@img/sharp-libvips-linux-x64"
packs.get("sharp").versions[stable].optionalDependencies[vips] = stable
const native = publish(vips, stable)
const get = async url => {
  assert.ok(url.startsWith(registry))
  const pack = packs.get(decodeURIComponent(url.slice(registry.length)))
  assert.ok(pack, `unexpected registry request: ${url}`)
  return pack
}
const resolve = () => wranglerGraph(root, version, get, 96, now)
const graph = await resolve()
const { packages, hash, url, published } = graph
assert.equal(packages.find(p => p.name === "pathe").version, "2.0.0")
assert.equal(packages.length, 9)
const target = { packages, hash, url }
const system = "x86_64-linux"
const pin = { version, published, systems: { [system]: target } }
const provenance = { dependencies: packages.map(p => ({
  source: "npm", version: p.version, url: p.url, hash: p.hash, releaseDate: p.published,
})) }
const request = { url, hash, pin, dependencies: wranglerRequests(target, provenance, system) }
assert.equal(request.dependencies.length, packages.length)
assert.throws(() => wranglerPackages(packages.slice(1)), /native bindings/)
assert.throws(() => wranglerPackages([...packages, packages[0]]), /invalid Wrangler graph/)
provenance.dependencies[0].hash = hash
assert.throws(() => wranglerRequests(target, provenance, system), /package mismatch/)
native.time[stable] = ago(84)
await assert.rejects(resolve(), TooYoung)
native.time[stable] = "2026-02-30T00:00:00Z"
await assert.rejects(resolve(), /invalid release time/)
native.time[stable] = packages.find(p => p.name === vips).published
const dist = native.versions[stable].dist
const original = dist.tarball
dist.tarball = "https://example.invalid/test.tgz"
await assert.rejects(resolve(), /unapproved artifact URL/)
dist.tarball = original
dependencies.foreign = stable
await assert.rejects(resolve(), /unreviewed Wrangler dependency/)
delete dependencies.foreign
publish("pathe", "2.2.0", {}, 100)
assert.equal((await resolve()).packages.find(p => p.name === "pathe").version, "2.2.0")
assert.deepEqual(await wranglerGraph(root, version, get, 96, now, packages), graph)
const unenv = packs.get("unenv").versions[dependencies.unenv]
unenv.peerDependencies = { esbuild: "^2.0.0" }
unenv.peerDependenciesMeta = { esbuild: { optional: true } }
await assert.rejects(resolve(), /conflicting Wrangler ranges/)
delete unenv.peerDependencies
const state = mkdtempSync(join(tmpdir(), "wrangler-test-"))
try {
  const recipes = join(import.meta.dir, "../../../modules/tools/recipes")
  const tool = { recipe: "wrangler", floors: { catalog: "4.173.1" }, minAgeHours: 0 }
  const office = { update: { recipes, system }, policy: { minimumReleaseAgeHours: 96, ages: {} } }
  const waits = []
  const run = () => select(office, tool, undefined, now, get, waits)
  publish("zod", stable, {}, 84)
  publish("wrangler", "4.177.0", { dependencies: { ...dependencies, zod: stable } }, 1)
  const choice = await run()
  assert.equal(choice.version, version)
  assert.match(waits[0], /4.177.0: dependency younger than 96 hours/)
  tool.hold = "4.177.0"
  await assert.rejects(run(), /no eligible release/)
  tool.hold = version
  const file = join(state, "tools.lock.json")
  writeFileSync(file, lockText({ wrangler: choice }))
  const pins = readPins(file)
  assert.deepEqual(pins.wrangler, choice)
  if (process.argv[2]) { writeFileSync(process.argv[2], lockText(pins)) }
  tool.version = version
  assert.equal(await select(office, tool, pins.wrangler, now, assert.fail, []), pins.wrangler)
  const recipe = JSON.parse(readFileSync(join(recipes, "wrangler/recipe.json"), "utf8"))
  provenance.dependencies[0].hash = packages[0].hash
  const locked = () => lockedRequest({ version: 1, tools: { wrangler: pin } }, "wrangler", { wrangler: recipe }, system,
    { source: "npm", version, releaseDate: published, url, hash, ...provenance })
  assert.deepEqual(locked().dependencies, request.dependencies)
  provenance.dependencies.pop()
  assert.throws(locked, /Wrangler graph mismatch/)
  const offline = () => verifyWrangler(request, state, 96, true, false, () => assert.fail("offline metadata"))
  await assert.rejects(offline(), /missing verified offline/)
  await verifyWrangler(request, state, 96, false, true, get)
  await offline()
  const ordinary = () => verifyWrangler(request, state, 96, false, false, () => assert.fail("cached metadata"))
  const outage = () => verifyWrangler(request, state, 96, false, true, async () => {
    throw Object.assign(new Error("registry unavailable"), { code: "ETIMEDOUT" })
  })
  await assert.rejects(outage(), /registry unavailable/)
  await ordinary()
  await offline()
  const dist = packs.get("unenv").versions[dependencies.unenv].dist
  const original = dist.integrity
  dist.integrity = hash
  await assert.rejects(verifyWrangler(request, state, 96, false, true, get), /lock mismatch/)
  dist.integrity = original
  await assert.rejects(outage(), /registry unavailable/)
  await assert.rejects(ordinary(), /conflicting Wrangler graph/)
  await assert.rejects(offline(), /conflicting Wrangler graph/)
  await verifyWrangler(request, state, 96, false, true, get)
  await ordinary()
  await offline()
  const saved = packages[0].hash
  packages[0].hash = hash
  await assert.rejects(offline(), /missing verified offline/)
  await assert.rejects(verifyWrangler(request, state, 96, false, true, get), /lock mismatch/)
  packages[0].hash = saved
  packages.push({ ...packages[0], name: "zod", url: `${registry}zod/-/zod-${stable}.tgz` })
  await assert.rejects(verifyWrangler(request, state, 96, false, true, get), /lock mismatch/)
} finally {
  rmSync(state, { recursive: true, force: true })
}
process.stdout.write("PASS: simulated Wrangler graph, dependency age, native packages, provenance and offline replay\n")
