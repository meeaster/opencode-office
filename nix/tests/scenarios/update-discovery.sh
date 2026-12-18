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
const listing = "https://api.github.com/repos/anomalyco/opencode/releases?per_page=10"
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
    const rows = Array.from({length:10},(_,i)=>({...release,tag_name:`v3.${page}.${i}`,prerelease:true}))
    if (page===target) rows[9]=release
    return rows
  })
  if (target<=20) assert.equal(result.candidates.opencode?.version,"2.5.2")
  else assert.match(result.outcomes["pin opencode"],/^blocked: no eligible opencode release found within 20 pages/)
  return calls
}
assert.deepEqual(await scan(1),[1])
assert.deepEqual(await scan(3),[1,2,3])
assert.deepEqual(await scan(21),Array.from({length:20},(_,i)=>i+1))
failure=504
for (const fault of ["server","timeout"]) assert.deepEqual(await scan(3,fault),[1,2,2,3])
console.log("PASS: lazy GitHub pages, release cap and one retry of the failed page")
for (failure of [429, 500, 504, 403, 404]) {
  requests.length = 0
  const result = await check(now)
  assert.equal(requests.filter(path => path.endsWith('/releases')).length,failure>=500?2:1)
  const status = failure === 429 || failure >= 500 ? "retry" : "blocked"
  assert.equal(result.outcomes["pin opencode"], status+": publisher metadata: HTTP "+failure)
  assert.deepEqual(result.candidates,{})
}
failure = 0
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
