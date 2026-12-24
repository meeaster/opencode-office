# Evaluate a mixed profile and run discovery without fetching any payloads.
# Wrangler and direnv locks and registry listings are simulated.
owner
cat >office.nix <<'NIX'
{ config, ... }: {
  imports = [ ./selection.nix ];
  home = { username = "dev"; homeDirectory = "/home/dev"; stateVersion = "26.11"; };
  programs.direnv = {
    enable = true;
    package = config.office.tools.direnv.package;
    nix-direnv.enable = true;
  };
  office.tools.direnv = { bins = [ "direnv" ]; floors.shell = "0"; };
  office.tools.nix-direnv = { bins = [ "nix-direnv-rc" ]; floors.shell = "0"; };
  office = {
    name = "personal";
    update.directory = "/home/dev/office-config";
    catalog = [ "sqlite" "ffmpeg" "git-filter-repo" "wrangler" ];
    aws.enable = true;
  };
}
NIX
echo '{}' >selection.nix
git add selection.nix
manifest() { nix eval --offline --no-update-lock-file --json .#homeConfigurations.personal.config.office.manifest; }
status_json() { OFFICE_MANIFEST="$1" bun --no-install /src/nix/helper/main.ts status --json; }
manifest >"$HOME/stock"
status_json "$HOME/stock" | jq -e '.coverage.uncovered==7 and
  (.tools | all(to_entries[]; .value.recipe==null and
    .value.availableRecipe==(.key as $id | if ["aws-cli","wrangler","direnv"]|index($id) then $id else null end) and
    .value.source==(if .key=="aws-cli" then "upstream-release" else "nixpkgs" end)))'
pass "existing packages remain selected until opt-in, including the fixed AWS ZIP"

bun --no-install --no-env-file "$TESTS/fixtures/wrangler/graph.mjs" tools.lock.json
cat >"$HOME/mix.ts" <<'TS'
import { lockText, readPins } from "/src/nix/helper/update-tools.ts"
const system = "x86_64-linux"
const stock = await Bun.file(process.env.HOME+"/stock").json()
const pins = readPins("tools.lock.json")
function add(id, version, {url, hash, published}) {
  pins[id] = {version, published, systems:{[system]:{url,hash}}}
}
const aws = stock.tools["aws-cli"].provenance
add("aws-cli", aws.version, {...aws, published:aws.releaseDate})
pins["aws-cli"].systems[system].signature = Buffer.from(await Bun.file("/src/nix/helper/aws/aws.sig").bytes()).toString("base64")
add("direnv","2.37.0",{
  published:"2026-01-01T00:00:00Z",hash:"sha256-"+Buffer.alloc(32).toString("base64"),
  url:"https://github.com/direnv/direnv/releases/download/v2.37.0/direnv.linux-amd64",
})
await Bun.write("tools.lock.json",lockText(pins))
TS
bun "$HOME/mix.ts"
cat >selection.nix <<'NIX'
{ lib, ... }: {
  office.policy.screening = true;
  office.toolsLock = ./tools.lock.json;
  office.tools = lib.genAttrs [ "aws-cli" "wrangler" "direnv" ]
    (id: { source = "upstream"; } // lib.optionalAttrs (id == "aws-cli") { hold = "2.40.4"; })
    // lib.genAttrs [ "sqlite" "ffmpeg" "git-filter-repo" "nix-direnv" ]
    (_: { updateExemption = "follows an automatic nixpkgs input"; });
}
NIX
commit combined
nix eval --offline --raw .#homeConfigurations.personal.activationPackage.drvPath
manifest >"$HOME/selected"
cat >"$HOME/check.ts" <<'TS'
import assert from "node:assert/strict"
import update from "/src/nix/helper/commands/update.ts"
import { lockedRequest } from "/src/nix/helper/admission-stage.ts"
const m = await Bun.file(process.env.HOME+"/selected").json()
const lock = await Bun.file("tools.lock.json").json()
if (!process.argv.includes("--drift")) {
  for (const [id,tool] of Object.entries(m.tools)) {
    if (tool.source !== "upstream") continue
    lockedRequest(lock,id,m.admissionRecipes,m.update.system,tool.provenance)
  }
}
m.update.flock = "flock"
globalThis.fetch = assert.fail
await update(m,["--check"],async url => {
  if (url==="https://registry.npmjs.org/wrangler") return {name:"wrangler",versions:{"4.176.0":{}}}
  assert.equal(url,"https://api.github.com/repos/direnv/direnv/releases?per_page=100")
  return [{tag_name:"v2.37.1",draft:false,prerelease:false,published_at:"2026-02-01T00:00:00Z",assets:[{
    name:"direnv.linux-amd64",created_at:"2026-02-02T00:00:00Z",digest:"sha256:"+"a".repeat(64),
    browser_download_url:"https://github.com/direnv/direnv/releases/download/v2.37.1/direnv.linux-amd64",
  }]}]
})
TS
bun "$HOME/check.ts" >/out/check.json
status_json "$HOME/selected" >/out/status.json
jq -es 'length==2 and all(.[]; .coverage=={tracked:2,held:1,exempt:4,uncovered:0} and
  .tools.direnv.candidate=="2.37.1" and .tools["aws-cli"].held=="2.40.4" and
  .tools.wrangler.mechanism=="npm" and .tools.wrangler.eligibility=="current")' /out/{check,status}.json
git diff --exit-code HEAD
pass "mixed upstream profile: provenance, independent discovery, CLI coverage and preserved working lock"

jq '.tools.wrangler.systems["x86_64-linux"].packages[0].hash=.tools.wrangler.systems["x86_64-linux"].hash' tools.lock.json >changed
mv changed tools.lock.json
commit drift
status_json "$HOME/selected" | jq -e '.tools.wrangler.tracking=="uncovered" and
  (.tools.wrangler.reason|contains("working lock differs")) and .tools.direnv.tracking=="tracked"'
if bun "$HOME/check.ts" --drift >/out/drift.json 2>error; then fail "accepted changed Wrangler dependency"; fi
jq -e '.status=="blocked" and (.outcomes["pin wrangler"]|contains("applied selection differs"))' /out/drift.json
pass "a changed dependency at an unchanged Wrangler version blocks discovery"
