# Simulated GitHub metadata and inert script payloads. Real profile admission,
# Nix fixed outputs, timer entry point, activation, rollback and persistence.
mkdir config
cd config
cp -R /src/{flake.nix,flake.lock,nix,packages} .
sed -i '/^      overlays.default/i\
      homeConfigurations.controller = self.lib.mkOffice { inputs = { inherit self; }; modules = [ ./nix/template/office.nix ./controller.nix ]; };\
      homeConfigurations.personal = self.lib.mkOffice { inputs = { inherit self; }; modules = [ ./nix/template/office.nix ./test.nix ]; };' flake.nix
cat >controller.nix <<'NIX'
{ lib, ... }: {
  office.catalog = [ "jq" ];
}
NIX
cat >test.nix <<'NIX'
{ config, lib, ... }: {
  programs.direnv = {
    enable = true;
    package = config.office.tools.direnv.package;
    nix-direnv.enable = true;
  };
  office = {
    update = { directory = "/home/dev/config"; mode = "automatic"; requireToolUpdates = true; };
    # This container calls the timer handler directly; user systemd is exercised in the VM.
    jobs = lib.mkForce {};
    toolsLock = ./tools.lock.json;
    catalog = [ "shfmt" "jq" "sops" "fd" ];
    tools = {
      shfmt = { source = "upstream"; minAgeHours = 72; };
      jq = { source = "upstream"; minAgeHours = 120; };
      sops = { source = "upstream"; hold = "9.0.0"; };
      direnv = { source = "upstream"; bins = [ "direnv" ]; floors.shell = "0"; };
      fd.updateExemption = "reviewed with the fixed input";
    };
  };
  home.activation.failure = lib.hm.dag.entryAfter [ "linkGeneration" ] ''
    if [[ -e /home/dev/fail-transition && ${config.office.tools.shfmt.package.version} != 9.0.0 ]]; then exit 17; fi
  '';
}
NIX
cat >"$HOME/feed.ts" <<'TS'
import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"
import { writeFileSync } from "node:fs"
import { lockText } from "/src/nix/helper/update-tools.ts"
const evidence = {}, feeds = {}, pins = {}
const system = "x86_64-linux"
for (const id of ["shfmt","jq","sops","direnv"]) {
  const recipe = await Bun.file(`nix/modules/tools/recipes/${id}/recipe.json`).json()
  const api = `https://api.github.com/repos/${recipe.feed}/releases`
  feeds[api+"?per_page=100"] = [0,1,2,3].map(i => {
    const version = "9.0."+i
    const time = new Date(Date.now()-[240,144,96,24][i]*3600000).toISOString()
    const [tag,name] = recipe.systems[system].asset.replaceAll("{version}",version).split("/")
    const url = `https://github.com/${recipe.feed}/releases/download/${tag}/${name}`
    const source = `#!${Bun.which("bash")}\necho "${id}${id==="jq"?"-":" "}${version}"\n`
    const hash = createHash("sha256").update(source).digest("hex")
    writeFileSync(process.env.HOME+"/source",source)
    execFileSync("nix-store",["--add-fixed","sha256",process.env.HOME+"/source"])
    if (!i) pins[id]={version,published:time,systems:{[system]:{url,hash:"sha256-"+Buffer.from(hash,"hex").toString("base64")}}}
    // Both feeds have replacement uploads. Only shfmt has an eligible intermediate.
    const created = (id==="direnv" && i || id==="shfmt" && i===2) ? new Date(Date.now()-3600000).toISOString() : time
    evidence[url]={kind:"github-release-api-time",metadata:`${api}/tags/${tag}`,time,created,hash}
    return {tag_name:tag,published_at:time,draft:false,prerelease:false,assets:[{name,created_at:time,browser_download_url:url,digest:"sha256:"+hash}]}
  })
}
await Bun.write(process.env.HOME+"/evidence.json",JSON.stringify(evidence))
await Bun.write("tools.lock.json",lockText(pins))
await Bun.write(process.env.HOME+"/feeds",JSON.stringify(feeds))
TS
bun "$HOME/feed.ts"
cat >"$HOME/receipts.ts" <<'TS'
import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
const [manifest, alternate] = process.argv.slice(2)
const home = process.env.HOME
const evidence = await Bun.file(home + "/evidence.json").json()
const state = JSON.parse(readFileSync(manifest, "utf8")).stateDir
function write(dir: string, entries: Record<string, { metadata: string }>) {
  const folder = join(dir, "admission", "assets")
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  for (const [url, item] of Object.entries(entries)) {
    const key = createHash("sha256").update(JSON.stringify([url, (item as { hash?: string }).hash])).digest("hex")
    writeFileSync(join(folder, key), JSON.stringify(item))
  }
}
write(state, evidence)
const created = new Date(Math.floor(Date.now() / 1000 - 3600) * 1000).toISOString().slice(0, 19) + "Z"
write(alternate, Object.fromEntries(Object.entries(evidence).map(([url, item]) =>
  [url, item.metadata.includes("jqlang/jq") ? { ...item, created } : item])))
TS
git init -q; commit baseline
controller() { nix eval --offline --no-update-lock-file --json .#homeConfigurations.controller.config.office.manifest; }
controller >"$HOME/controller"
bun "$HOME/receipts.ts" "$HOME/controller" "$HOME/state-shorter"
# Freeze the original 24 global directories independently of the new catalog.
jq -c . nix/policy/sources.json | sha256sum | grep -F '64d337817521e154daee5ac781b03f985f7e749d9f984883f33869ee174c9750'
jq -e --slurpfile defaults nix/policy/sources.json '.policy.sources.releases==$defaults[0] and .tools.jq.source=="nixpkgs"' "$HOME/controller"
admit() { OFFICE_MANIFEST="$HOME/$1" bun /src/nix/helper/main.ts policy admit .#personal --json >"$HOME/report"; }
reject() {
  if admit "$1"; then fail "accepted $1"; fi
  jq -e --arg reason "$2" '.tools.jq.reason | contains($reason)' "$HOME/report" || { jq .reasons "$HOME/report"; fail "$1"; }
}
sed -i '2i\  office.policy.sources.releases = lib.mkForce (lib.importJSON ./nix/policy/sources.json);' controller.nix
controller >"$HOME/restricted"
git restore controller.nix
reject restricted 'unapproved release URL'
sed -i '2i\  office.policy.sources.releases = lib.mkForce [];' test.nix
if nix eval --offline --raw .#homeConfigurations.personal.activationPackage.drvPath >"$HOME/log" 2>&1; then fail "ignored candidate restriction"; fi
grep -F 'office.policy: unapproved source, missing hash or incomplete provenance for jq' "$HOME/log"
git restore test.nix
jq 'del(.admissionRecipes.jq)' "$HOME/controller" >"$HOME/old"
reject old 'unapproved recipe: jq'
jq '.admissionRecipes.jq.systems["x86_64-linux"].asset="jq-{version}/another-asset"' "$HOME/controller" >"$HOME/other"
reject other 'unapproved publisher URL'
jq '.policy.ages.catalog=300' "$HOME/controller" >"$HOME/strict"
reject strict 'younger than 300 hours'
jq '.tools.jq.minAgeHours=301' "$HOME/controller" >"$HOME/longer"
reject longer 'younger than 301 hours'
sed -i 's/minAgeHours = 120/minAgeHours = 0/' test.nix
jq --arg state "$HOME/state-shorter" '.tools.jq.minAgeHours=0 | .stateDir=$state' "$HOME/controller" >"$HOME/shorter"
# nixpkgs to the publisher channel: only a zero already applied covers the switch.
jq '.tools.jq.minAgeHours=1' "$HOME/shorter" >"$HOME/nonzero"
reject nonzero 'younger than 72 hours'
jq 'del(.tools.jq.minAgeHours)' "$HOME/shorter" >"$HOME/unset"
reject unset 'younger than 72 hours'
admit shorter || { jq .reasons "$HOME/report"; fail "applied and declared zero across the channel switch"; }
git restore test.nix
sed -i '/^  office = {/a\    manifest.tools.alias = { inherit (config.office.tools.jq) source recipe floors provenance; inherit (config.office.tools.jq.provenance) version; };' test.nix
if admit controller; then fail "relabeled recipe"; fi
jq -e '.tools.alias.reason | contains("tool/recipe identity mismatch")' "$HOME/report" || { jq .reasons "$HOME/report"; fail alias; }
git restore test.nix
admit controller || { jq .reasons "$HOME/report"; fail admission; }
jq -e '.ok and .tools.jq.status=="admitted"' "$HOME/report"
pass "stock controller admits the first opt-in only with installed recipe, default sources and sufficient age"
gen=$(build)
test -x "$gen/home-path/bin/shfmt"
"$gen/activate"
hash -r
# Never use the synthetic jq for assertions.
json=$(command -v jq)
if [[ $json == "$HOME/.nix-profile/bin/jq" ]]; then json=$(PATH=${PATH#*:} command -v jq); fi
office policy check --json | "$json" -e '.ok'
"$json" -e --slurpfile defaults nix/policy/sources.json '.policy.sources.releases==$defaults[0]' "$MANIFEST"
check_refusal() {
  "$json" "$1" "$MANIFEST" >"$HOME/modified"
  if OFFICE_MANIFEST="$HOME/modified" office policy check --json >"$HOME/report"; then fail "accepted $1"; fi
  "$json" -e --arg reason "$2" 'any(.reasons[];contains($reason))' "$HOME/report" || { cat "$HOME/report"; fail "$1"; }
}
check_refusal '.acquisitions.jq=.tools.jq.provenance' 'unapproved release URL'
check_refusal '.tools.alias=.tools.jq' 'unapproved release URL'
check_refusal '.tools.fd.provenance.dependencies=[.tools.jq.provenance]' 'unapproved release URL'
check_refusal '.tools.jq.provenance.url+=".other"' 'lock/recipe provenance mismatch'
check_refusal 'del(.admissionRecipes.jq)' 'unapproved recipe: jq'
check_refusal '.policy.sources.releases=[]' 'unapproved release URL'
mkdir -p "$HOME/audit/nix/policy"
cp flake.lock "$HOME/audit/"
"$json" '{jq:.tools.jq.provenance}' "$MANIFEST" >"$HOME/audit/nix/policy/releases.json"
if office policy admit "$HOME/audit" --json >"$HOME/report"; then fail "recipe leaked into author audit"; fi
"$json" -e 'any(.reasons[]; startswith("jq ") and contains("unapproved release URL"))' "$HOME/report"
pass "installed check revalidates the exact lock; same bytes denied to other tools, acquisitions and directory audits"
cat >"$HOME/run.ts" <<'TS'
import update from "/src/nix/helper/commands/update.ts"
const m = await Bun.file(process.env.MANIFEST).json()
const feeds = await Bun.file(process.env.HOME+"/feeds").json()
const [mode, fault] = process.argv.slice(2)
const calls = new Set()
await update(m,[mode],async url => {
  if (calls.has(url)) throw Error("repeated publisher listing "+url)
  calls.add(url)
  if (url.includes("getsops")) throw Error("held feed contacted")
  const rows = feeds[url]
  if (fault && url.includes("mvdan")) {
    const file = rows[fault==="fallback" ? 1 : 2].assets[0]
    if (fault==="missing") delete file.digest
    else file.digest="sha256:"+"0".repeat(64)
  }
  return rows
})
TS
run() { bun "$HOME/run.ts" "$@"; }
office status --json | "$json" -e '.coverage.tracked==0 and .tools.jq.eligibility=="unchecked"'
office check
run --check | "$json" -e '.tools.shfmt.candidate=="9.0.2" and .tools.jq.candidate=="9.0.1" and
  .tools.jq.effectiveAgeHours==120 and .tools.sops.held=="9.0.0" and
  .coverage=={tracked:3,held:1,exempt:1,uncovered:0}'
office check
"$json" 'del(.tools.fd.updateExemption)' "$MANIFEST" >"$HOME/uncovered"
if OFFICE_MANIFEST="$HOME/uncovered" office check >error 2>&1; then fail "uncovered tool"; fi
grep -F 'missing tool updates: fd' error
pass "explicit enforcement and independent release ages, intermediate fallback and exact hold"
initial=$(git rev-parse HEAD)
for fault in missing tampered fallback; do
  if run --timer "$fault" >error 2>&1; then fail "$fault accepted"; fi
  office status --json | "$json" -e --arg phase "$([[ $fault == missing ]] && echo discovery || echo admission)" \
    '.updates.last.status=="blocked" and .updates.last.phase==$phase'
  test "$(git rev-parse HEAD)" = "$initial"
  test "$(shfmt --version)" = 'shfmt 9.0.0'
done
touch "$HOME/fail-transition"
if run --timer >error 2>&1; then fail "accepted failed transition"; fi
office status --json | "$json" -e '.updates.last.status=="failed, rolled back"' || { tail -50 error; fail rollback; }
test "$(git rev-parse HEAD)" = "$initial"
test "$(shfmt --version)" = 'shfmt 9.0.0'
git diff --exit-code HEAD
rm "$HOME/fail-transition"
pass "missing or corrupt evidence and a failed activation leave the original lock and executables"
run --timer | "$json" -e '.status=="updated" and (.changes|length)==2 and
  .tools.shfmt.selected=="9.0.1" and .tools.shfmt.candidate==null and .tools.jq.selected=="9.0.1" and
  .tools.shfmt.latestEligible=="9.0.1" and .tools.shfmt.eligibility=="updated" and
  (.tools.shfmt.reason|contains("9.0.2: deferred:") and (contains("direnv")|not)) and
  (.tools.direnv.reason|contains("9.0.1: deferred:") and (contains("shfmt")|not)) and
  (.outcomes["pin direnv"]|startswith("deferred:")) and .tools.direnv.candidate==null'
test "$(direnv version)" = 'direnv 9.0.0'
test "$(shfmt --version)" = 'shfmt 9.0.1'
test "$("$HOME/.nix-profile/bin/jq" --version)" = 'jq-9.0.1'
test "$(sops --version)" = 'sops 9.0.0'
test "$(git diff-tree --no-commit-id --name-only -r HEAD)" = tools.lock.json
updated=$(git rev-parse HEAD)
run --timer | "$json" -e '.status=="deferred" and .changes==[] and (.deferred|length)==7'
test "$(git rev-parse HEAD)" = "$updated"
git diff --exit-code HEAD
pass "timer activated two independently selected tools and repeated without publishing another lock"
