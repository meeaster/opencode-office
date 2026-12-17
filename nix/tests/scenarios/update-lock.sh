# Exercise the Git persistence boundary with a real Nix-generated lock diff.
# The local remote is a fixture, not a production source approval.
owner
third_party
cp "$TESTS/fixtures/update-previous.json" pins.json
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
const pins = await Bun.file(join(stage, "pins.json")).json()
pins.opencode = (await Bun.file("/src/nix/modules/update/pins.json").json()).opencode
await Bun.write(join(stage, "pins.json"), JSON.stringify(pins, null, 2) + "\n")
source.persist(stage, ["flake.lock", "pins.json"], true)
TS
(cd "$HOME/ticker"; sed -i 's/"1.0"/"1.1"/' module.nix; commit newer)
bun "$HOME/lock.ts"
test "$(git diff-tree --no-commit-id --name-only -r HEAD)" = $'flake.lock\npins.json'
cmp "$HOME/state/candidate/flake.lock" flake.lock
cmp "$HOME/state/candidate/pins.json" pins.json
test "$(git ls-files -s staged)" = "$entry"
grep -Fx dirty unrelated
test "$(git -C "$HOME/ticker" rev-parse HEAD)" = "$(jq -r .nodes.ticker.locked.rev flake.lock)"
build
pass "Git persists exactly two updater-owned files, preserves unrelated work and rebuilds frozen"
