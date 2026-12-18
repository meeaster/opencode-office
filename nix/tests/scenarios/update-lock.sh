# Exercise the Git persistence boundary with a real Nix-generated lock diff.
# The local remote is a fixture, not a production source approval.
owner
third_party
cp "$TESTS/fixtures/n3/old.json" tools.lock.json
touch unrelated staged
commit source
echo dirty >unrelated
echo owner >staged
git add staged
entry=$(git ls-files -s staged)
mkdir "$HOME/state"
cat >"$HOME/lock.ts" <<'TS'
import { checkout } from "/src/nix/helper/update-source.ts"
import { join } from "node:path"
import { spawnSync } from "node:child_process"
import { strict as assert } from "node:assert"
const state = join(process.env.HOME!, "state")
const stage = join(state, "candidate")
const source = checkout(process.cwd(), state)
source.unchanged(stage)
const child = spawnSync("nix", ["flake", "update", "ticker"], { cwd: stage, stdio:"inherit" })
assert.equal(child.status, 0)
const pins = await Bun.file(join(stage, "tools.lock.json")).json()
pins.tools.opencode = (await Bun.file("/src/nix/tests/fixtures/n3/new.json").json()).tools.opencode
await Bun.write(join(stage, "tools.lock.json"), JSON.stringify(pins, null, 2) + "\n")
source.persist(stage, ["flake.lock", "tools.lock.json"], true)
TS
(cd "$HOME/ticker"; sed -i 's/"1.0"/"1.1"/' module.nix; commit newer)
bun "$HOME/lock.ts"
test "$(git diff-tree --no-commit-id --name-only -r HEAD)" = $'flake.lock\ntools.lock.json'
cmp "$HOME/state/candidate/flake.lock" flake.lock
cmp "$HOME/state/candidate/tools.lock.json" tools.lock.json
test "$(git ls-files -s staged)" = "$entry"
grep -Fx dirty unrelated
test "$(git -C "$HOME/ticker" rev-parse HEAD)" = "$(jq -r .nodes.ticker.locked.rev flake.lock)"
build
pass "Git persists exactly two updater-owned files, preserves unrelated work and rebuilds frozen"
# Graft an upstream lock with a new local, approved dependency. Only the test
# process advances time; observations are actual ancestor checks in the fixture.
mkdir "$HOME/graph" "$HOME/upstream"
cp flake.lock "$HOME/graph/"
git init -q "$HOME/dependency"
(cd "$HOME/dependency"; echo '{ outputs = _: {}; }' >flake.nix; commit new)
(cd "$HOME/upstream"; echo '{ inputs.dep.url = "git+file:///home/dev/dependency"; outputs = _: {}; }' >flake.nix; nix flake lock)
jq '.policy.sources.flakes+=["file:///home/dev/dependency"] | .stateDir="/home/dev/graph-test"' \
  "$(build)/home-files/.local/share/office/current.json" >"$HOME/graph-manifest"
export OFFICE_MANIFEST="$HOME/graph-manifest"
bun --no-install "$TESTS/fixtures/admission/state.mjs" "$OFFICE_MANIFEST" releases
gpg=$(nix build --no-link --print-out-paths --impure --expr '(builtins.getFlake "git+file:///src").inputs.nixpkgs.legacyPackages.x86_64-linux.gnupg.out')
ln -s "$gpg" /src/nix/gnupg
cat >"$HOME/graph-test.ts" <<'TS'
import { importGraph } from "/src/nix/helper/update-source.ts"
import assert from "node:assert/strict"
const dir = "/home/dev/graph"
const file = dir+"/flake.lock"
const lock = await Bun.file(file).json()
const check = (...args) => {
  const child = Bun.spawnSync(["bun","--no-install","--preload","/src/nix/tests/fixtures/admission/observer.mjs","/src/nix/helper/main.ts","policy","admit",dir,"--json",...args])
  return JSON.parse(child.stdout.toString())
}
const initial = check()
assert.equal(initial.ok,false)
assert.equal(initial.reasons.length,2)
const first = await Bun.file("/home/dev/graph-test/admission/first-seen.json").json()
const now = Math.max(...Object.values(first).map(r=>Date.parse(r.time))) + 72*3600000
assert(Number.isFinite(now))
const clock = time => Bun.write("/home/dev/clock.js",`Date.now = () => ${time}`)
await clock(now)
function timed(...args) {
  const child = Bun.spawnSync(["bun","--no-install","--preload","/home/dev/clock.js","--preload","/src/nix/tests/fixtures/admission/observer.mjs","/src/nix/helper/main.ts","policy","admit",dir,"--json",...args])
  return JSON.parse(child.stdout.toString())
}
const production = Bun.spawnSync(["bun","--no-install","--preload","/home/dev/clock.js","/src/nix/helper/main.ts","policy","admit",dir,"--json"])
assert.equal(production.exitCode,0,production.stderr.toString())
const confirmed = JSON.parse(production.stdout.toString())
assert.equal(confirmed.ok,true)
assert.equal(confirmed.paths.filter(p=>p.path.includes("repo.radeon.com/") && p.classes.includes("age")).length,6)
assert.equal(confirmed.paths.filter(p=>p.path.startsWith("input office: ") && p.classes.includes("screened")).length,99)
console.log("PASS: production verifier rechecked six AMD pins with fixture observations")
const hash = lock.nodes.ticker.locked.narHash
delete lock.nodes.ticker.locked.narHash
await Bun.write(file, JSON.stringify(lock))
assert.equal(timed().ok,false)
const before = timed("--before-prefetch=ticker")
assert.equal(before.ok,false)
assert.equal(before.prefetchAllowed,true)
lock.nodes.ticker.locked.narHash = hash
importGraph(lock,"ticker","/home/dev/upstream")
await Bun.write(file, JSON.stringify(lock))
const pending = timed()
assert.equal(pending.ok,false)
assert.deepEqual(pending.reasons,["input dep: younger than 72 hours"])
const row = pending.paths.find(p=>p.path==="input dep")
assert.equal(row.evidence.kind,"first-seen-pending")
assert.equal(Date.parse(row.evidence.eligibleFrom),now+72*3600000)
await clock(now+72*3600000-1)
assert.equal(timed().ok,false)
await clock(now+72*3600000)
assert.equal(timed().ok,true)
assert.equal(lock.nodes.ticker.inputs.dep,"dep")
console.log("PASS: fixture observations: revision gate before hash; full transitive lock deferred then eligible at 72h")
TS
bun --no-install "$HOME/graph-test.ts"
