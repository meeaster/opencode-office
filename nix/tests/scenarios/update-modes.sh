# Metadata and admission are fixtures. Real updater, Git staging, modes, review and status.
mkdir config state recipes
cp -R /src/nix/modules/tools/recipes/opencode "$TESTS/fixtures/n3/recipes/mock" recipes/
cd config
git init -q
echo '{"version":7,"nodes":{"root":{}},"root":"root"}' >flake.lock
echo '{ outputs = _: { homeConfigurations.personal.activationPackage = throw "fixture build refused"; }; }' >flake.nix
cat >"$HOME/notify" <<'SH'
#!/bin/sh
echo "$1" >"$HOME/message"
SH
cat >"$HOME/admit" <<'SH'
#!/bin/sh
set -eu
test "$2" = --json
stage=${1%#personal}
test "$stage" != "$1"
test "$stage" != "$HOME/config"
jq -e '.tools.opencode.version=="2.5.2" and .tools.mock.version=="1.0.0"' "$stage/tools.lock.json" >/dev/null
cp "$stage/tools.lock.json" "$HOME/proposed"
if test -e "$HOME/incomplete"; then echo '{"ok":true}'; exit 0; fi
if test -e "$HOME/pending"; then
  echo '{"ok":false,"reasons":["opencode: waiting for evidence"],"tools":{"opencode":{"status":"pending","reason":"opencode: waiting for evidence","eligibleAt":"2099-01-01T00:00:00Z"},"mock":{"status":"held","reason":"explicit hold"}}}'
  exit 1
fi
if test -e "$HOME/allow"; then
  echo '{"ok":true,"paths":[{"path":"profile personal","evidence":{"outPath":"fixture"}}],"tools":{"opencode":{"status":"admitted","reason":"fixture"},"mock":{"status":"held","reason":"explicit hold"}}}'
  exit 0
fi
echo '{"ok":false,"tools":{"opencode":{"status":"refused","reason":"fixture digest mismatch"},"mock":{"status":"held","reason":"explicit hold"}}}'
exit 1
SH
chmod +x "$HOME"/{notify,admit}
cat >"$HOME/run.ts" <<'TS'
import update from "/src/nix/helper/commands/update.ts"
import { strict as assert } from "node:assert"
const home = process.env.HOME
const [mode, action] = process.argv.slice(2)
import { start, finish } from "/src/nix/helper/ui.ts"
const m = {
  name:"personal",stateDir:home+"/state",services:{},lifecycle:{},
  update:{ mode, directory:home+"/config",system:"x86_64-linux",profile:"personal",
    recipes:home+"/recipes", reviewedSource:home+"/reviewed",
    inputs:{}, flock:"flock", path:process.env.PATH, notifyCommand:[home+"/notify"], admitCommand:[home+"/admit"] },
  policy:{ minimumReleaseAgeHours:72, ages:{} },
  tools:{
    stock:{source:"nixpkgs",version:"4.2.0",recipe:null},
    mock:{source:"upstream",recipe:"mock",version:"1.0.0",hold:"1.0.0",floors:{fixture:"0"}},
    opencode:{source:"upstream",recipe:"opencode",version:"2.5.1",floors:{fixture:"2.4.0"}},
  },
}
await Bun.write(home+"/manifest",JSON.stringify(m))
const old = "2020-01-01T00:00:00Z"
const fresh = new Date().toISOString()
const args = process.argv.slice(3)
start("update", args, m)
await update(m, args, async url => {
  if (url === "https://registry.npmjs.org/@fixture%2fmock-linux") {
    assert.equal(action,"--lock")
    const name = "@fixture/mock-linux"
    const versions = Object.fromEntries(["1.0.0","1.1.0"].map(version=>[version,{version,name,dist:{
      tarball:`https://registry.npmjs.org/${name}/-/mock-linux-${version}.tgz`,
      integrity:"sha512-"+Buffer.alloc(64).toString("base64"),
    }}]))
    return {name,versions,time:{"1.0.0":old,"1.1.0":old}}
  }
  assert.equal(url, "https://api.github.com/repos/anomalyco/opencode/releases?per_page=100")
  const versions = mode==="seed" ? ["2.5.1"] : ["2.5.1","2.5.3","2.5.2"]
  return versions.map(version=>{
    const name = "opencode-linux-x64.tar.gz"
    return {tag_name:"v"+version, draft:false, prerelease:false, published_at:old,
      assets:[{name,browser_download_url:`https://github.com/anomalyco/opencode/releases/download/v${version}/${name}`,
        created_at:version==="2.5.3"?fresh:old,digest:"sha256:"+"a".repeat(64)}]}
  })
})
finish()
TS
run() { bun --no-install "$HOME/run.ts" "$@"; }
run seed --lock >"$HOME/baseline"
cp "$HOME/baseline" tools.lock.json
commit initial
mkdir "$HOME/reviewed"
cp flake.* tools.lock.json "$HOME/reviewed"
run manual --lock >"$HOME/latest"
run manual --lock >"$HOME/replay"
cmp "$HOME/latest" "$HOME/replay"
jq -S . "$HOME/latest" | cmp - "$HOME/latest"
jq -e '.tools | keys==["mock","opencode"] and .mock.version=="1.0.0" and .opencode.version=="2.5.2"' "$HOME/latest"
pass "fixture npm hold, latest eligible GitHub fallback, deterministic sorted lock replay"
status() { OFFICE_MANIFEST="$HOME/manifest" bun --no-install /src/nix/helper/main.ts status --json; }
if run manual --timer; then fail "manual timer ran"; fi
run manual --check | jq -e '.status=="available"'
export SHELL="$(command -v bash)"
TERM=xterm script -qec "bun --no-install $HOME/run.ts manual --check" /dev/null </dev/null >"$HOME/tty"
grep -F "◆  available · 1 change" "$HOME/tty"
if grep -q latestEligible "$HOME/tty"; then fail "JSON leaked to TTY"; fi
TERM=xterm script -qec "bun --no-install $HOME/run.ts manual --json --check" /dev/null </dev/null | jq -e '.status=="available"'
status | jq -e '.tools.stock.source=="nixpkgs" and .tools.mock.held=="1.0.0" and
  (.tools.opencode | .selected=="2.5.1" and .latestEligible=="2.5.2" and (.reason|contains("younger than 72h")))'
run notify --timer
grep -Fx 'Office updates: opencode 2.5.1 -> 2.5.2' "$HOME/message"
test ! -e "$HOME/proposed"
echo changed >>flake.nix
if run automatic --timer; then fail "unreviewed module accepted"; fi
status | jq -e '.updates.last.reason|contains("needs review")'
test ! -e "$HOME/proposed"
git restore flake.nix
pass "manual, check and notify never apply; automatic rejects changed local source before admission"
for mode in manual automatic; do
  args=()
  if [[ $mode = automatic ]]; then args=(--timer); fi
  if run "$mode" "${args[@]}"; then fail "admission bypassed"; fi
  cmp "$HOME/proposed" "$HOME/latest"
  rm "$HOME/proposed"
  cmp tools.lock.json "$HOME/baseline"
  git diff --exit-code HEAD
  status | jq -e '.updates.last.phase=="admission" and .updates.last.status=="blocked" and
    (.tools.opencode.reason|contains("fixture digest mismatch")) and (.tools.opencode|has("latestEligible")|not)'
done
pass "manual and automatic stage the same lock; fixture refusal in status leaves working bytes intact"
touch "$HOME/incomplete"
if run manual; then fail "accepted incomplete admission"; fi
status | jq -e '.updates.last.phase=="admission" and (.tools.opencode.reason|contains("missing admission result"))'
rm "$HOME/incomplete" "$HOME/proposed"
touch "$HOME/pending"
run automatic --timer
status | jq -e '.updates.last.status=="deferred" and (.tools.opencode.reason|contains("eligible from 2099-01-01"))'
cmp tools.lock.json "$HOME/baseline"
rm "$HOME/pending" "$HOME/proposed"
touch "$HOME/allow"
if run automatic --timer >"$HOME/build-log" 2>&1; then fail "failed build accepted"; fi
cat "$HOME/build-log"
grep -F 'fixture build refused' "$HOME/build-log"
status | jq -e '.updates.last.phase=="build" and .updates.last.status=="failed"'
cmp tools.lock.json "$HOME/baseline"
git diff --exit-code HEAD
pass "missing verdict refused; real offline build failure after fixture approval leaves lock byte-identical"

# Check that the actual module binds a scheduled update to the evaluated source.
owner
sed -i '/^  office.name/a\  office.update = { directory = "/home/dev/office-config"; mode = "automatic"; };' office.nix
commit reviewed
nix eval --no-update-lock-file --json .#homeConfigurations.personal.config.office.manifest.update \
  --apply 'u: { inherit (u) system reviewedSource keepGenerations schedule; }' >"$HOME/policy"
jq -e '.system=="x86_64-linux" and .keepGenerations==5 and .schedule=="daily"' "$HOME/policy"
cat >"$HOME/review.ts" <<'TS'
import { checkout, reviewed } from "/src/nix/helper/update-source.ts"
const state = process.env.HOME+"/state"
const source = checkout(process.cwd(), state)
const stage = state+"/snapshot"
source.unchanged(stage)
reviewed(stage, (await Bun.file(process.env.HOME+"/policy").json()).reviewedSource)
TS
bun --no-install "$HOME/review.ts"
pass "evaluated automatic policy retains the exact tracked source and daily/five defaults"
