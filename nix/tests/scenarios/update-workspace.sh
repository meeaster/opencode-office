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
const blocked = () => {
  assert.throws(() => first.persist("snapshot",["tools.lock.json"],true),/blocked: lock files locally modified/)
  assert.equal(git("rev-parse","HEAD"),first.head)
}
blocked()
assert.equal(git("ls-files","-s"),before)
assert.equal(await Bun.file(repo+"/tools.lock.json").text(),"dirty\n")
git("add","tools.lock.json")
blocked()
assert.equal(git("show",":tools.lock.json"),"dirty")
git("restore","--source=HEAD","--staged","--worktree","--","tools.lock.json")
const next = first.persist("snapshot",["tools.lock.json"],true)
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
assert.throws(() => first.persist("snapshot",["flake.lock"],true),/blocked: workspace diverged/)
assert.equal(git("rev-parse","main"),next)
TS
bun --no-install workspace.ts
pass "committed workspace export, exclusions, lock publication and branch races"
