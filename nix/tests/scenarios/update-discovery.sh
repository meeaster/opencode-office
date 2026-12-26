set -euo pipefail
mkdir origin
cd origin
git init -q
echo old >version
commit first
base=$(git rev-parse HEAD)
echo new >version
GIT_AUTHOR_DATE=2001-01-01T00:00:00Z GIT_COMMITTER_DATE=2001-01-01T00:00:00Z commit fresh
git clone -q --bare . "$HOME/remote.git"
git --git-dir="$HOME/remote.git" log --format='%H %cI' >"$HOME/commits"
cat >"$HOME/discover.ts" <<'TS'
import { strict as assert } from "node:assert"
import { discover, github } from "/src/nix/helper/update-discovery.ts"
const commits = (await Bun.file("commits").text()).trim().split("\n").map(line => {
  const [sha, date] = line.split(" ")
  return { sha, commit: { committer: { date: date.replace("+00:00", "Z") } } }
})
const repo = { type: "github", owner: "example", repo: "test" }
const lock = {root:"root",nodes:{root:{inputs:{test:"test"}},test:{original:repo,locked:{...repo,rev:commits[1].sha}}}}
const m = {update:{recipes:"/src/nix/modules/tools/recipes",system:"x86_64-linux",inputs:{test:"example/test"}},policy:{minimumReleaseAgeHours:72,ages:{},sources:{flakes:["github:example/test"]}},tools:{opencode:{source:"upstream",recipe:"opencode",version:"2.5.1",floors:{test:"2.5.0"}}}}
const seen = {}
const now = Date.parse("2026-12-16T00:00:00Z")
const pins = await Bun.file("/src/nix/tests/fixtures/n3/new.json").json()
const pin = pins.tools.opencode.systems["x86_64-linux"]
const release = {
  tag_name: "v2.5.2", draft: false, prerelease:false, published_at:"2026-12-16T00:00:00Z",
  assets:[{ name:"opencode-linux-x64.tar.gz", created_at:"2026-12-16T00:00:00Z", digest:`sha256:${"c".repeat(64)}`, browser_download_url:pin.url.replace("2.5.1","2.5.2") }]
}
let failure = 0
const requests = []
const server = Bun.serve({hostname:"127.0.0.1",port:0,fetch(req) {
  const path = new URL(req.url).pathname
  requests.push(path)
  if (failure && path.endsWith("/releases")) return new Response(null,{status:failure})
  if (path.endsWith("/"+commits[0].sha)) return Response.json(commits[0])
  if (path.endsWith("/commits")) return Response.json(commits)
  if (path.endsWith("/releases")) return Response.json([release])
  return new Response("no download", {status:403})
}})
const get = url => github(url.replace("https://api.github.com", server.url.origin))
const check = time => discover(m, structuredClone(lock), structuredClone(pins.tools), seen, () => time, get)
assert.equal((await check(now)).deferred.length,2)
assert.equal((await check(now + 72*3600000 - 60000)).changes.length,0)
const eligible = await check(now + 72*3600000)
assert.equal(eligible.changes.length,2)
assert.equal(eligible.candidates.opencode.version,"2.5.2")
assert.equal(requests.length,7)
console.log("PASS: fixture observations: backdated commit and release deferred at 71h59m, eligible at 72h from first sight/publication; metadata only")
let tick = now
const immediate = await discover({...m,policy:{...m.policy,minimumReleaseAgeHours:0}},
  structuredClone(lock), pins.tools, {}, () => tick++, get)
assert.equal(immediate.changes.length,2)
console.log("PASS: zero wait admits both the release and a tip first observed after discovery started")
// An owner-named nixpkgs input follows nixos-unstable; nothing else may.
async function automatic(names, source, ref, fail) {
  const [owner, name] = source.split("/")
  const revision = {type:"github",owner,repo:name}
  const node = {original:{...revision,...ref?{ref}:{}},locked:{...revision,rev:commits[1].sha}}
  const config = {...m,tools:{},policy:{...m.policy,sources:{flakes:["github:"+source]}},
    update:{...m.update,inputs:{tools:source},automaticInputs:names}}
  const ledger = {}, urls = []
  const run = time => discover(config,{root:"root",nodes:{root:{inputs:{tools:"tools"}},tools:structuredClone(node)}},{},ledger,()=>time,async url => {
    urls.push(url)
    if (fail) throw Error("publisher broke")
    return url.includes("/commits?") ? commits : commits[0]
  })
  await run(now)
  return {plan:await run(now+72*3600000),urls,ledger}
}
const unstable = await automatic(["tools"],"NixOS/nixpkgs","nixos-unstable")
assert.equal(unstable.plan.outcomes["input tools"],"available")
assert.match(unstable.urls[0],/sha=nixos-unstable$/)
assert.match(unstable.ledger["github:NixOS/nixpkgs/"+commits[0].sha].metadata,/compare\/nixos-unstable\.\.\./)
for (const [names,source,ref,outcome] of [
  [[],"NixOS/nixpkgs","nixos-unstable",/^blocked: branch requires owner review/],
  [["other"],"NixOS/nixpkgs","nixos-unstable",/^blocked: branch requires owner review/],
  [["tools"],"NixOS/nixpkgs","nixos-26.11",/^skipped: automatic input requires/],
  [["tools"],"NixOS/nixpkgs",undefined,/^skipped: automatic input requires/],
  [["tools"],"example/nixpkgs","nixos-unstable",/^skipped: automatic input requires/],
]) {
  const {plan} = await automatic(names,source,ref)
  assert.match(plan.outcomes["input tools"],outcome)
  assert.deepEqual(plan.inputs,[])
}
assert.equal((await automatic(["tools"],"NixOS/nixpkgs","nixos-unstable",true)).plan.outcomes["input tools"],"skipped: publisher broke")
console.log("PASS: only a named NixOS/nixpkgs input follows nixos-unstable; its failures are skipped")
const listing = "https://api.github.com/repos/anomalyco/opencode/releases?per_page=100"
async function scan(target, fault) {
  const calls = []
  const result = await discover({...m,update:{...m.update,inputs:{}}},lock,pins.tools,{},()=>now+72*3600000,async url => {
    const page = Number(new URL(url).searchParams.get("page") ?? "1")
    calls.push(page)
    assert.equal(url,listing+(page===1?"":"&page="+page))
    if (page===2 && fault && calls.length===2) {
      if (fault==="timeout") throw new DOMException("deadline","TimeoutError")
      return get(url)
    }
    const rows = Array.from({length:100},(_,i)=>({...release,tag_name:`v3.${page}.${i}`,prerelease:true}))
    if (page===target) return [...rows.slice(0,8),release,{...release,tag_name:"v2.5.1"}]
    return rows
  })
  if (target<=2) assert.equal(result.candidates.opencode?.version,"2.5.2")
  else assert.match(result.outcomes["pin opencode"],/^blocked: no eligible opencode release found within 2 pages/)
  return calls
}
assert.deepEqual(await scan(1),[1])
assert.deepEqual(await scan(2),[1,2])
assert.deepEqual(await scan(3),[1,2])
failure=504
for (const fault of ["server","timeout"]) assert.deepEqual(await scan(2,fault),[1,2,2])
console.log("PASS: GitHub pages, release cap and one retry of the failed page")
// The same publications yield different choices, including an older page
// with a higher eligible version than a recent backport.
const { select } = await import("/src/nix/helper/update-tools.ts")
const dated = (v, hours) => {
  const published_at = new Date(now - hours*3600000).toISOString()
  return {...release,tag_name:"v"+v,published_at,assets:[{...release.assets[0],created_at:published_at,
    browser_download_url:pin.url.replace("2.5.1",v)}]}
}
const pagesByAge = async url => url.includes("&page=2")
  ? [dated("2.6.0",192)]
  : [dated("2.7.0",48),dated("2.5.2",144),dated("2.5.1",156),...Array.from({length:97},(_,i)=>dated("2.4."+i,168))]
const fullPages = async url => Array.from({length:100},(_,i)=>dated(url.includes("&page=")?"2.3."+i:i?"2.4."+i:"2.5.1",240))
assert.equal(await select(m,m.tools.opencode,pins.tools.opencode,now,fullPages,[]),pins.tools.opencode)
for (const [minAgeHours,expected] of [[24,"2.7.0"],[72,"2.6.0"],[120,"2.6.0"],[200,"2.5.1"]]) {
  const best = await select(m,{...m.tools.opencode,minAgeHours},pins.tools.opencode,now,pagesByAge,[])
  assert.equal(best.version,expected)
}
console.log("PASS: identical release feed, four independent age cutoffs, backport and cross-page ranking")
async function counted(pages, tool = {}, previous = pins.tools.opencode) {
  let requests = 0
  const best = await select(m,{...m.tools.opencode,...tool},previous ?? undefined,now,async url => {
    requests++
    return pages[url.includes("&page=2") ? 1 : 0]
  },[])
  return [best.version,requests]
}
const full = (...first) => [...first,...Array.from({length:100-first.length},(_,i)=>dated("2.4."+(99-i),240))]
const top = full(dated("2.5.2",144),dated("2.5.1",156))
assert.deepEqual(await counted([top,[dated("2.3.0",300)]]),["2.5.2",2])
const newer = Array.from({length:100},(_,i)=>dated("2.6."+(99-i),100))
assert.deepEqual(await counted([newer,[dated("2.5.1",156),dated("2.5.0",168)]]),["2.6.99",2])
// Page two outranks page one: the installed release was published after a higher one.
for (const page of [
  top,
  full({draft:true,tag_name:null},dated("2.5.1",100)),
  full(dated("2.5.1",100),{...dated("3.0.0",120),draft:true},{...dated("2.9.0",130),prerelease:true}),
  full(dated("2.5.1",100),dated("2.6.0",144)),
  full(dated("2.5.1",100),dated("2.4.0",110),dated("2.4.100",120)),
  [...newer.slice(1),dated("2.5.1",156)],
]) assert.deepEqual(await counted([page,[dated("2.7.0",192)]]),["2.7.0",2])
assert.deepEqual(await counted([top,[dated("2.3.0",300)]],{},null),["2.5.2",2])
assert.deepEqual(await counted([top,[dated("2.6.0",192)]],{hold:"2.6.0"}),["2.6.0",2])
assert.deepEqual(await counted([top,[]],{hold:"2.5.2"}),["2.5.2",1])
assert.deepEqual(await counted([],{hold:"2.5.1"}),["2.5.1",0])
for (const flag of ["draft","prerelease"]) {
  const hidden = full({...dated("2.5.1",100),[flag]:true})
  const older = Array.from({length:100},(_,i)=>dated("2.3."+i,300))
  await assert.rejects(counted([hidden,older]),/no eligible opencode release found within 2 pages/)
}
console.log("PASS: full pages read on even for descending versions; exact holds stop early")
for (failure of [429, 500, 504, 403, 404]) {
  requests.length = 0
  const result = await check(now)
  assert.equal(requests.filter(path => path.endsWith('/releases')).length,failure>=500?2:1)
  const status = failure === 429 || failure >= 500 ? "retry" : "blocked"
  assert.equal(result.outcomes["pin opencode"], status+": publisher metadata: HTTP "+failure)
  assert.deepEqual(result.candidates,{})
}
failure = 0
const originalFetch = globalThis.fetch
for (const remaining of ["0","1",null]) {
  globalThis.fetch = async () => new Response(null,{status:403,headers:remaining?{"x-ratelimit-remaining":remaining}:{}})
  const result = await discover({...m,update:{...m.update,inputs:{}}},lock,pins.tools,{},()=>now)
  assert.equal(result.outcomes["pin opencode"],(remaining==="0"?"retry":"blocked")+": publisher metadata: HTTP 403")
}
globalThis.fetch = originalFetch
for (const code of ["ECONNRESET","EAI_AGAIN","ENOTFOUND","ETIMEDOUT","TimeoutError"]) {
  const result = await discover(m, structuredClone(lock), pins.tools, seen, () => now, async () => {
    throw Object.assign(new Error(),{code})
  })
  assert.equal(result.outcomes["pin opencode"],"retry: publisher metadata: "+code)
  assert.match(result.outcomes["input test"],/^blocked:/)
}
m.tools.opencode.hold = "2.5.1"
assert.equal((await check(now + 72*3600000)).changes.length,1)
delete m.tools.opencode.hold
m.policy.ages.test = 96
assert.equal((await check(now+72*3600000)).changes.length,1)
delete m.policy.ages.test
m.tools.opencode.floors.test = "2.5.3"
assert.equal((await check(now+72*3600000)).changes.length,1)
m.tools.opencode.floors.test = "2.5.0"
release.assets[0].created_at = "2026-12-17T00:00:00Z"
assert.equal((await check(now+72*3600000)).changes.length,1)
release.assets[0].created_at = release.published_at
m.policy.sources.flakes = []
const partial = await check(now+72*3600000)
assert.match(partial.outcomes["input test"], /blocked: unexpected flake source/)
assert.deepEqual(partial.changes, ["opencode 2.5.1 -> 2.5.2"])
m.policy.sources.flakes = ["github:example/test"]
console.log("PASS: stricter consumer age, floor, replacement asset age and unapproved source")
release.assets[0].digest = "bad"
const other = await check(now+72*3600000)
assert.match(other.outcomes["pin opencode"], /blocked: invalid opencode release asset/)
assert.deepEqual(other.changes, ["test -> "+commits[0].sha])
release.published_at = "invalid"
assert.match((await check(now)).outcomes["pin opencode"], /invalid metadata date/)
pin.url = "https://example.invalid/"
assert.match((await check(now)).outcomes["pin opencode"], /invalid tools.lock.json/)
console.log("PASS: exact hold, rejected hash, date and provenance")
server.stop()
const busy = Array.from({length:207}, (_,i) => ({...commits[0],sha:(i+1).toString(16).padStart(40,"0")}))
busy.push(...commits)
const pages = []
const advanced = await discover(m, structuredClone(lock), {}, seen, () => now+72*3600000, async url => {
  if (url.endsWith("/"+busy[0].sha)) return busy[0]
  const page = Number(new URL(url).searchParams.get("page") ?? "1")
  pages.push(page)
  if (page>1) assert.equal(new URL(url).searchParams.get("sha"), busy[0].sha)
  return busy.slice((page-1)*100,page*100)
})
assert.deepEqual(pages,[1,2,3])
assert.deepEqual(advanced.changes,["test -> "+commits[0].sha])
console.log("PASS: previously observed eligible tip reached behind 207 fresh commits; blocked sources independent")
TS
cd "$HOME"
bun discover.ts
