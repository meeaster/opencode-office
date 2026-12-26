# Fixture for the packaging track: reviewed xurl release, real independent
# GitHub digest/asset evidence and download. No simulated clocks or receipts.
mkdir stage
cd stage
cp /src/flake.lock .
cp -R /src/nix/lib .
sed '/^  outputs =/,$ d' /src/flake.nix >flake.nix
cat >>flake.nix <<'NIX'
  outputs = { nixpkgs, ... }: let
    pkgs = import nixpkgs { system = "x86_64-linux"; };
    pin = (pkgs.lib.importJSON ./tools.lock.json).tools.xurl;
    recipe = { bins = [ "xurl" ]; smoke = [ "xurl" "--version" ]; id = "xurl"; kind = "github-release"; feed = "xdevplatform/xurl";
      systems.x86_64-linux = { asset = "v{version}/xurl_Linux_x86_64.tar.gz"; member = "xurl"; format = "tar.gz"; }; };
    tool = import ./lib/tool.nix { inherit pkgs recipe pin; };
    policy = { minimumReleaseAgeHours = 72; ages = {}; };
  in {
    library = "${./lib}";
    inherit recipe;
    homeConfigurations.test = {
      config.office.toolsLock = ./tools.lock.json;
      activationPackage = pkgs.runCommand "fixture" { src = tool.src; } "cp $src $out";
      config.office.manifest = {
        inherit policy;
        tools.xurl = {
          inherit (pin) version;
          recipe = recipe.id;
          source = "upstream";
          floors.test = "0";
          provenance = pin.systems.x86_64-linux // { source = "upstream-release"; inherit (pin) version; releaseDate = pin.published; };
        };
      };
    };
  };
}
NIX
bun --no-install -e '
const pin=Object.values(await Bun.file("/src/nix/policy/releases.json").json()).find(p=>p.url.includes("/xurl/"))
const hash="sha256-"+Buffer.from(pin.hash,"hex").toString("base64")
await Bun.write("tools.lock.json", JSON.stringify({version:1,tools:{xurl:{published:pin.releaseDate,version:pin.version,systems:{"x86_64-linux":{hash,url:pin.url}}}}},null,2)+"\n")'
export OFFICE_MANIFEST="$HOME/applied"
jq -n --slurpfile git /src/nix/policy/git.json \
  --slurpfile releases /src/nix/policy/releases.json --slurpfile sources /src/nix/policy/sources.json \
  --arg lib "$(nix eval --offline --no-update-lock-file --raw "path:$PWD#library")" \
  --argjson recipe "$(nix eval --offline --no-update-lock-file --json "path:$PWD#recipe")" \
  '{stateDir:"/home/dev/state",admissionLedger:"/src/nix/policy/ledger.json",gitEvidence:$git[0],
    releases:$releases[0],policy:{ages:{},minimumReleaseAgeHours:72,sources:{releases:$sources[0],flakes:["github:NixOS/nixpkgs","github:nix-community/home-manager"]}},
    admissionLibrary:$lib, admissionRecipes:{xurl:$recipe}}' >"$OFFICE_MANIFEST"
admit() {
  local snapshot
  snapshot=$(nix-store --add "$PWD")
  bun --no-install --no-env-file /src/nix/helper/main.ts policy admit "$snapshot#test" --json "$@"
}
admit >/out/xurl.json || { cat /out/xurl.json; fail "xurl lock"; }
path=$(jq -er 'select(.ok and .tools.xurl.status=="admitted") | .paths[]|select(.classes|index("staged"))|.evidence.path' /out/xurl.json)
test "$(nix hash file "$path")" = "$(jq -r '.tools.xurl.systems."x86_64-linux".hash' tools.lock.json)"
jq -e 'any(.paths[]; .evidence.kind=="github-release-api-time" and .evidence.created)' /out/xurl.json
pass "fixture recipe, real xurl age, hash and staged Nix fixed output"

# The store stays warm, but there are no local API receipts in this state.
jq '.stateDir="/home/dev/replay"' "$OFFICE_MANIFEST" >"$HOME/offline"
OFFICE_MANIFEST="$HOME/offline" admit --offline >"$HOME/report"
jq -e --arg path "$path" '.ok and any(.paths[]; .evidence.kind=="reviewed-release") and
  any(.paths[]; .evidence.path==$path and (.classes|index("staged")))' "$HOME/report"
for change in 'del(.url)' '.version="9.9.9"' '.releaseDate="2001-01-01T00:00:00Z"' '.hash=("0"*64)'; do
  jq "(.releases[] | select(.url|contains(\"/xurl/\"))) |= ($change)" "$HOME/offline" >"$HOME/modified"
  if OFFICE_MANIFEST="$HOME/modified" admit --offline >"$HOME/report"; then fail "accepted $change"; fi
  jq -e 'any(.reasons[]; contains("changed release hash or provenance"))' "$HOME/report"
done
jq '.tools.xurl={recipe:"xurl",minAgeHours:100000}' "$HOME/offline" >"$HOME/modified"
if OFFICE_MANIFEST="$HOME/modified" admit --offline >"$HOME/report"; then fail "ignored tool wait"; fi
jq -e '.tools.xurl.status=="pending" and (.tools.xurl.reason|contains("younger than 100000 hours"))' "$HOME/report"
jq '(.gitEvidence[]|select(.narHash)).narHash="sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="' "$HOME/offline" >"$HOME/modified"
if OFFICE_MANIFEST="$HOME/modified" admit --offline >"$HOME/report"; then fail "changed offline NAR hash"; fi
jq -e 'any(.reasons[]; contains("changed input narHash"))' "$HOME/report"
pass "offline replay binds the reviewed input tree and exact release, including its configured wait"

cp tools.lock.json "$HOME/original"
for change in 's|github.com|example.invalid|' 's|sha256-.|sha256-X|'; do
  sed "$change" "$HOME/original" >tools.lock.json
  if admit >"$HOME/report"; then fail "changed lock accepted"; fi
  jq -e '.tools.xurl.status=="refused" and (.ok|not)' "$HOME/report"
done
pass "warm fixed output cannot authorize a different publisher or digest"
cp "$HOME/original" tools.lock.json
jq '.policy.ages.test=100000' "$OFFICE_MANIFEST" >"$HOME/strict"
if OFFICE_MANIFEST="$HOME/strict" admit >"$HOME/report"; then fail "unused age floor"; fi
jq -e '.tools.xurl.status=="pending" and .tools.xurl.eligibleAt and
  .pending==[{reason:.tools.xurl.reason,eligibleAt:.tools.xurl.eligibleAt}]' "$HOME/report"
pass "independent publisher evidence must clear the selected consumer age before reuse"

# npm-kind fixture with the real public declaration but no staged receipt or
# screening toolchain. The static catalog's receipt cannot stand in for one.
sed -i 's/upstream-release/npm/;s/xurl/linux/g;s/github-release/npm/;s|xdevplatform/linux|@oxlint/binding-linux-x64-gnu|;s|v{version}/linux_Linux_x86_64.tar.gz|@oxlint/binding-linux-x64-gnu|' flake.nix
jq '."@oxlint/binding-linux-x64-gnu" | {version:1, tools:{linux:{published:.releaseDate,version,systems:{"x86_64-linux":{hash:.integrity,url}}}}}' /src/nix/policy/packages.json >tools.lock.json
jq --arg lib "$(nix eval --offline --no-update-lock-file --raw "path:$PWD#library")" \
   --argjson recipe "$(nix eval --offline --no-update-lock-file --json "path:$PWD#recipe")" \
   '.admissionLibrary=$lib | .admissionRecipes={linux:$recipe}' "$OFFICE_MANIFEST" >"$HOME/npm"
if OFFICE_MANIFEST="$HOME/npm" admit >"$HOME/report"; then fail "absent npm screening"; fi
jq -e '.tools.linux.status=="refused" and (.tools.linux.reason|contains("missing cold Socket Firewall receipt"))' "$HOME/report" || { cat "$HOME/report"; fail "wrong refusal"; }
pass "standalone npm lock cannot use the collection receipt or bypass the cold screen"
