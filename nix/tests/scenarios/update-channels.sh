# Simulated publisher metadata. Never contact registries or download a payload.
cat >channels.ts <<'TS'
import assert from "node:assert/strict"
import { lockText, readPins, select } from "/src/nix/helper/update-tools.ts"
import { discover } from "/src/nix/helper/update-discovery.ts"
import { toolReport } from "/src/nix/helper/update-report.ts"
import { lockedRequest } from "/src/nix/helper/admission-stage.ts"
import { distributionEvidence, distributionObserver } from "/src/nix/helper/distributions.ts"
const system = "x86_64-linux"
const recipes = "/src/nix/modules/tools/recipes"
const recipe = await Bun.file(`${recipes}/oxlint/recipe.json`).json()
const tool = { recipe:"oxlint", source:"upstream", floors:{lint:"1.2.0"}, minAgeHours:0 }
const m = { update:{ system, recipes }, policy:{ minimumReleaseAgeHours:96, ages:{} },
  tools:{oxlint:tool}, admissionRecipes:{oxlint:recipe} }
const now = Date.parse("2026-12-16T00:00:00Z")
const ago = hours => new Date(now-hours*3600_000).toISOString()
const integrity = "sha512-"+Buffer.alloc(64).toString("base64")
const packs = {}
for (const name of [recipe.feed,recipe.binding]) {
  const data = packs[name] = { name, versions:{}, time:{} }
  for (const [version, hours] of [["1.2.0",120],["1.3.0",84],["1.4.0",180]]) {
    data.time[version] = ago(name === recipe.feed ? 1 : hours)
    data.versions[version] = { name, version, deprecated:version==="1.4.0",
      optionalDependencies:name===recipe.feed?{[recipe.binding]:version}:{},
      dist:{integrity, tarball:`https://registry.npmjs.org/${name}/-/${name.split("/").pop()}-${version}.tgz`} }
  }
}
const get = async url => packs[decodeURIComponent(url.slice("https://registry.npmjs.org/".length))]
const waits = []
const pin = await select(m,tool,undefined,now,get,waits)
assert.equal(pin.version,"1.2.0")
assert.match(waits[0],/1.3.0: younger than 96h/)
assert.equal(toolReport(m,null).coverage.uncovered,1)
m.admissionBin = "/fixture"
assert.equal(toolReport(m,null).coverage.tracked,0)
assert.equal(toolReport(m,null).tools.oxlint.eligibility,"unchecked")
assert.equal(toolReport(m,{outcomes:{"pin oxlint":"current"}}).coverage.tracked,1)
assert.equal(toolReport({...m,admissionRecipes:{}},null).coverage.uncovered,1)
assert.equal(toolReport(m,{outcomes:{"pin oxlint":"retry: publisher metadata: HTTP 429"}}).coverage.tracked,0)
const lock = {version:1,tools:{oxlint:pin}}
const {binding,url,hash} = pin.systems[system]
const child = {source:"npm",url:binding.url,hash:binding.hash,version:pin.version,releaseDate:binding.published}
const p = {source:"npm",url,hash,version:pin.version,releaseDate:pin.published,dependencies:[child]}
const request = () => lockedRequest(lock,"oxlint",m.admissionRecipes,system,p)
assert.equal(request().dependencies[0].url,binding.url)
child.releaseDate = ago(1)
assert.throws(request,/binding mismatch/)
packs[recipe.feed].versions["1.2.0"].dependencies = {other:"1.0.0"}
await assert.rejects(select(m,tool,undefined,now,get,[]),/transitive dependencies/)
console.log("PASS: named exception cannot shorten binding age; missing screening, changed child and undeclared graph refused")
const hex = "a".repeat(64)
const file = "node-v26.1.0-linux-x64.tar.xz"
let sums = `${hex}  ${file}\n`
globalThis.fetch = async url => {
  assert.ok(url.startsWith("https://nodejs.org/dist/"))
  if (url.endsWith("/index.json")) return Response.json([{version:"v26.1.0",date:"2026-12-01",files:["linux-x64"]}])
  assert.ok(url.endsWith("/v26.1.0/SHASUMS256.txt"))
  return new Response(sums,{headers:{"last-modified":new Date(ago(4)).toUTCString()}})
}
const verified = await distributionEvidence("node","26.1.0")
assert.equal(verified.time,Date.parse(ago(4)))
await assert.rejects(distributionObserver(verified.url,"b".repeat(64),"26.1.0"),/hash mismatch/)
sums += sums
await assert.rejects(distributionEvidence("node","26.1.0"),/ambiguous/)
console.log("PASS: later checksum upload dominates release date and exact distribution digest is independently checked")
const rust = await Bun.file(`${recipes}/rust/recipe.json`).json()
const platform = rust.systems[system]
const version = "1.100.1"
const published = "2026-11-27T23:59:59Z"
const parts = [platform.asset,...platform.components].map((asset,i) => ({
  url:asset.replace("{date}",published.slice(0,10)).replace("{version}",version),
  hash:"sha256-"+Buffer.alloc(32,i).toString("base64"),
}))
const component = file => ({ ...file, source:"upstream-release", version, releaseDate:published })
const release = { ...component(parts[0]), dependencies:parts.slice(1).map(component) }
const set = {version,published,systems:{[system]:{...parts[0],components:parts.slice(1)}}}
await Bun.write("tools.lock.json",lockText({rust:set}))
assert.deepEqual(readPins("tools.lock.json"),{rust:set})
const rustRequest = () => lockedRequest({version:1,tools:{rust:set}},"rust",{rust},system,release)
assert.equal(rustRequest().dependencies.length,5)
assert.match(rustRequest().dependencies[2].url,/windows-msvc/)
release.dependencies[2].url = parts[2].url
assert.throws(rustRequest,/component mismatch/)
release.dependencies.pop()
assert.throws(rustRequest,/invalid Rust component set/)
console.log("PASS: exact six-part Rust toolchain, changed Windows target and missing component refused")
for (const [id, versions, expected] of [
  ["imagemagick",["7.1.2-9","7.1.2-10","7.1.2-rc"],"7.1.2-10"],
  ["yt-dlp",["2026.02.29","2026.01.04","2026.02.02"],"2026.02.02"],
]) {
  const recipe = await Bun.file(`${recipes}/${id}/recipe.json`).json()
  const assets = versions.map(version => {
    const asset = recipe.systems[system].asset.replaceAll("{version}",version)
    const [tag_name,name] = asset.split("/")
    return {tag_name,draft:false,prerelease:false,published_at:ago(168),assets:[{
      name,created_at:ago(168),digest:`sha256:${hex}`,browser_download_url:`https://github.com/${recipe.feed}/releases/download/${asset}`,
    }]}
  })
  const selected = await select(m,{recipe:id,floors:{}},undefined,now,async()=>assets,[])
  assert.equal(selected.version,expected)
  if (id==="imagemagick") {
    assert.equal((await select(m,{recipe:id,floors:{image:"7.1.2"}},undefined,now,async()=>assets,[])).version,expected)
    await assert.rejects(select(m,{recipe:id,floors:{image:"7.1.2-11"}},undefined,now,async()=>assets,[]),/no eligible/)
  }
  await Bun.write("tools.lock.json",lockText({[id]:selected}))
  assert.deepEqual(readPins("tools.lock.json")[id],selected)
}
console.log("PASS: numeric rebuild suffixes and calendar-padded releases preserve publisher versions")
const python = await Bun.file(`${recipes}/python/recipe.json`).json()
const pythonURI = "https://www.python.org/api/v2/downloads/release/42/"
const pythonURL = "https://www.python.org/ftp/python/3.15.3/Python-3.15.3.tar.xz"
const releases = ["3.16.0","3.15.3"].map(v => ({name:`Python ${v}`,is_published:true,pre_release:false,
  release_date:ago(240),resource_uri:pythonURI}))
let size = "100"
globalThis.fetch = async (url,options) => {
  if (url===python.feed) return Response.json(releases)
  if (url==="https://www.python.org/api/v2/downloads/release_file/?release=42") {
    return Response.json([{url:pythonURL,release:pythonURI,is_source:true,filesize:100,sha256_sum:hex}])
  }
  assert.equal(url,pythonURL)
  assert.equal(options.method,"HEAD")
  return new Response(null,{headers:{"last-modified":new Date(ago(120)).toUTCString(),"content-length":size}})
}
const py = await select(m,{recipe:"python",floors:{}},undefined,now,async()=>releases,[])
assert.equal(py.version,"3.15.3")
assert.equal(py.published,ago(120))
size = "101"
await assert.rejects(distributionEvidence("python","3.15.3"),/size mismatch/)
const previous = {version:"3.15.2",published:ago(400),systems:{[system]:{
  url:pythonURL.replaceAll("3.15.3","3.15.2"),hash:parts[0].hash,
}}}
const scanPython = () => discover({...m,tools:{python:{source:"upstream",recipe:"python",version:previous.version,floors:{}}},
  update:{...m.update,inputs:{}}},{},{python:previous},{},()=>now,async()=>releases)
assert.match((await scanPython()).outcomes["pin python"],/^blocked: distribution size mismatch/)
const storage = globalThis.fetch
globalThis.fetch = (url,options) => url===pythonURL ? new Response(null,{status:503}) : storage(url,options)
assert.equal((await scanPython()).outcomes["pin python"],"retry: publisher metadata: HTTP 503")
console.log("PASS: Python stays within the reviewed minor series and requires matching source size and upload time")
const twg = await Bun.file(`${recipes}/twg/recipe.json`).json()
const registry = {name:twg.feed,versions:{},time:{}}
for (const version of ["1.6.0","1.6.1"]) {
  registry.versions[version] = {version,name:twg.feed,dist:{integrity,
    tarball:`https://registry.npmjs.org/${twg.feed}/-/twg-cli-linux-x64-${version}.tgz`}}
  registry.time[version] = ago(240)
}
globalThis.fetch = async url => {
  assert.match(url,/^https:\/\/teamwork-graph\.atlassian\.com\/cli\/SHA256SUMS-v1\.6\.[01]$/)
  const uploaded = ago(url.endsWith("1.6.0") ? 120 : 24)
  return new Response(`${hex}  twg-linux-x64-v${url.slice(-5)}\n`,{headers:{"last-modified":new Date(uploaded).toUTCString()}})
}
const cli = await select(m,{recipe:"twg",floors:{}},undefined,now,async()=>registry,[])
assert.equal(cli.version,"1.6.0")
const executable = cli.systems[system]
assert.equal(executable.executableHash,hex)
assert.throws(()=>lockedRequest({version:1,tools:{twg:cli}},"twg",{twg},system,
  {...executable,source:"npm",version:cli.version,releaseDate:cli.published,executableHash:"b".repeat(64)}),/executable checksum/)
console.log("PASS: TWG requires both independent clocks and the exact extracted executable digest")
const crate = "cargo-fframes"
const cargo = await Bun.file(`${recipes}/${crate}/recipe.json`).json()
cargo.lock = await Bun.file("/src/nix/policy/cargo-fframes.lock").text()
const releaseIndex = ["1.4.5","1.4.6","1.4.7"].map(vers=>({
  name:crate,vers,yanked:vers==="1.4.6",pubtime:ago(vers==="1.4.7"?12:144),cksum:hex,
}))
const cratePin = await select(m,{recipe:crate,floors:{}},undefined,now,async()=>releaseIndex,[])
assert.equal(cratePin.version,"1.4.5")
const artifacts = Bun.TOML.parse(cargo.lock).package.filter(p=>p.source)
  .map(p=>`https://static.crates.io/crates/${p.name}/${p.name}-${p.version}.crate`)
const root = {source:"cargo",version:cratePin.version,hash:hex,url:cratePin.systems[system].url,
  releaseDate:cratePin.published,artifacts}
const cargoRequest = () => lockedRequest({version:1,tools:{[crate]:cratePin}},crate,{[crate]:cargo},system,root)
assert.equal(cargoRequest().url,root.url)
artifacts.pop()
assert.throws(cargoRequest,/unreviewed Cargo dependencies/)
console.log("PASS: young or yanked crates skipped and missing reviewed dependency refused")
TS
bun channels.ts
