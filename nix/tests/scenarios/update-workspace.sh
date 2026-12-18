set -euo pipefail
git init -qb main workspace
cd workspace
echo '{}' >flake.lock
echo '{}' >tools.lock.json
echo 'import ./module.nix' >flake.nix
echo '{}' >module.nix
echo unrelated >notes
commit initial
git clone -q --bare . ../origin.git
git remote add origin "$HOME/origin.git"
echo edited >notes
git add notes
echo dirty >flake.nix
echo dirty >tools.lock.json
cd ..
cat >workspace.ts <<'TS'
import { strict as assert } from "node:assert"
import { workspace } from "/src/nix/helper/update-workspace.ts"
import { run } from "/src/nix/helper/update-source.ts"
const repo = process.cwd() + "/workspace"
const git = (...args: string[]) => run(["git", ...args], repo)
const config = { repository:repo, ref:"main", paths:["flake.nix","flake.lock","tools.lock.json","module.nix"], push:"origin" }
const dir = process.cwd() + "/candidate"
const stage = () => workspace(config, dir)
assert.throws(() => workspace({...config,ref:"missing"},dir))
assert.throws(() => workspace({...config,paths:config.paths.slice(0,-1)},dir), /missing workspace path/)
const before = git("ls-files","-s")
const first = stage()
assert.equal(first.digest,stage().digest)
assert.equal(first.head,git("rev-parse","main"))
assert.equal(await Bun.file(dir+"/notes").exists(),false)
assert.equal(await Bun.file(dir+"/tools.lock.json").text(),"{}\n")
first.unchanged("snapshot")
await Bun.write("snapshot/tools.lock.json",'{"version":1}\n')
const blocked = async () => {
  await assert.rejects(() => first.persist("snapshot",["tools.lock.json"],true),/blocked: lock files locally modified/)
  assert.equal(git("rev-parse","HEAD"),first.head)
}
await blocked()
assert.equal(git("ls-files","-s"),before)
assert.equal(await Bun.file(repo+"/tools.lock.json").text(),"dirty\n")
git("add","tools.lock.json")
await blocked()
assert.equal(git("show",":tools.lock.json"),"dirty")
git("restore","--source=HEAD","--staged","--worktree","--","tools.lock.json")
const next = await first.persist("snapshot",["tools.lock.json"],true)
first.publish(next)
assert.equal(await Bun.file(dir+"/tools.lock.json").text(),'{"version":1}\n')
assert.equal(git("rev-parse","origin/main"),next)
assert.equal(git("diff","--name-only",first.head,next),"tools.lock.json")
assert.equal(git("show","main:tools.lock.json"),'{"version":1}')
assert.equal(git("show",":tools.lock.json"),'{"version":1}')
assert.equal(await Bun.file(repo+"/tools.lock.json").text(),'{"version":1}\n')
assert.equal(git("diff","--cached","--name-only"),"notes")
assert.equal(git("show",":notes"),"edited")
assert.equal(git("diff","--name-only"),"flake.nix")
assert.equal(await Bun.file(repo+"/flake.nix").text(),"dirty\n")
await assert.rejects(() => first.persist("snapshot",["flake.lock"],true),/blocked: workspace diverged/)
assert.equal(git("rev-parse","main"),next)
TS
bun --no-install workspace.ts
pass "committed workspace export, exclusions, lock publication and branch races"

cat >"$HOME/attempt.ts" <<'TS'
import { workspace } from "/src/nix/helper/update-workspace.ts"
const config = { repository:process.cwd()+"/workspace", ref:"main", paths:["flake.nix","module.nix","flake.lock","tools.lock.json"] }
const source = workspace(config, process.cwd()+"/candidate")
await Bun.write("writer.pid", String(process.pid))
await source.persist("snapshot",["tools.lock.json","flake.lock"],true)
TS
cat >workspace/.git/hooks/reference-transaction <<'HOOK'
#!/bin/sh
set -eu
case "$TEST_CASE:$1" in
  edit:prepared)
    if git add notes 2>/dev/null || git switch other 2>/dev/null; then exit 1; fi
    echo late >tools.lock.json ;;
  interrupt:committed) kill -KILL "$(cat "$HOME/writer.pid")" ;;
esac
HOOK
git -C workspace branch other
chmod +x workspace/.git/hooks/reference-transaction
echo version2 >snapshot/tools.lock.json
echo newflake >snapshot/flake.lock
old=$(git -C workspace rev-parse HEAD)
if TEST_CASE=edit bun --no-install attempt.ts >refusal 2>&1; then fail "lost edit"; fi
grep -q "lock files locally modified" refusal
grep -qx late workspace/tools.lock.json
test "$(git -C workspace rev-parse HEAD)" = "$old"
test "$(git -C workspace diff --cached --name-only)" = notes
git -C workspace restore -- tools.lock.json
if TEST_CASE=interrupt bun --no-install attempt.ts; then fail "not interrupted"; fi
test -e workspace/.git/office-publication/receipt.json
bun --no-install -e 'import {recoverPublication} from "/src/nix/helper/update-publication.ts"; recoverPublication(process.cwd()+"/workspace")'
test "$(git -C workspace rev-parse HEAD^)" = "$old"
test "$(git -C workspace diff --cached --name-only)" = notes
test "$(git -C workspace diff --name-only)" = flake.nix
cmp workspace/tools.lock.json snapshot/tools.lock.json
cmp workspace/flake.lock snapshot/flake.lock
test ! -e workspace/.git/index.lock
pass "real Git checkout and staging excluded, racing edit preserved, committed interruption recovered"
