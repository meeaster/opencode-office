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
      activationPackage = pkgs.runCommand "fixture" { src = tool.src; extra = import ./extra.nix pkgs; } "cp $src $out";
      config.office.manifest = {
        inherit policy;
        acquisitions = builtins.fromJSON (builtins.readFile ./acquisitions.json);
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
echo '_: [ ]' >extra.nix
echo '{}' >acquisitions.json
export OFFICE_MANIFEST="$HOME/applied"
jq -n --slurpfile git /src/nix/policy/git.json --slurpfile verified /src/nix/policy/verified.json \
  --slurpfile releases /src/nix/policy/releases.json --slurpfile sources /src/nix/policy/sources.json \
  --arg lib "$(nix eval --offline --no-update-lock-file --raw "path:$PWD#library")" \
  --argjson recipe "$(nix eval --offline --no-update-lock-file --json "path:$PWD#recipe")" \
  '{stateDir:"/home/dev/state",admissionLedger:"/src/nix/policy/ledger.json",gitEvidence:$git[0], verified:$verified[0],
    releases:$releases[0],policy:{ages:{},minimumReleaseAgeHours:72,sources:{releases:$sources[0],flakes:["github:NixOS/nixpkgs","github:nix-community/home-manager"]}},
    admissionLibrary:$lib, admissionRecipes:{xurl:$recipe}}' >"$OFFICE_MANIFEST"
admit() {
  local snapshot
  snapshot=$(nix-store --add "$PWD")
  bun --no-install --no-env-file /src/nix/helper/main.ts policy admit "$snapshot#test" --json
}
admit >/out/xurl.json || { cat /out/xurl.json; fail "xurl lock"; }
path=$(jq -er 'select(.ok and .tools.xurl.status=="admitted") | .paths[]|select(.classes|index("staged"))|.evidence.path' /out/xurl.json)
test "$(nix hash file "$path")" = "$(jq -r '.tools.xurl.systems."x86_64-linux".hash' tools.lock.json)"
pass "fixture recipe, real xurl age, hash and staged Nix fixed output"

# A second package fetches the same download another way, as Office Desktop and
# Wrangler share ws: same URL and digest, plain fetchurl with its own name.
jq -c 'first(.[] | select(.url|contains("/xurl/")))' /src/nix/policy/releases.json >"$HOME/xurl.pin"
jq -c '{copy:.}' "$HOME/xurl.pin" >acquisitions.json
copy() {
  jq -r --arg name "$1" --arg hash "${2-}" \
    '"(pkgs.fetchurl { url = \"\(.url)\"; sha256 = \"\(if $hash=="" then .hash else $hash end)\";" +
     (if $name=="" then "" else " name = \"\($name)\";" end) + " })"' "$HOME/xurl.pin"
}
echo "pkgs: [ $(copy "") ]" >extra.nix
admit >/out/shared.json || { jq .reasons /out/shared.json; fail "shared download"; }
jq -e '.ok and .tools.xurl.status=="admitted" and
  ([.paths[]|select(.path=="profile test")|.evidence.leaves[]|select(.path|test("-(source|xurl_Linux_x86_64.tar.gz)$"))]|length)==2' /out/shared.json
pass "one download shared by a recipe fetch and a fetchurl is admitted"
refused() {
  if admit >"$HOME/report"; then fail "admitted $1"; fi
  jq -e --arg url "$2" 'any(.reasons[]; contains("undeclared or changed fixed output") and contains($url))' "$HOME/report" ||
    { jq .reasons "$HOME/report"; fail "wrong refusal: $1"; }
}
echo "pkgs: [ $(copy "") $(copy other.tar.gz) ]" >extra.nix
refused "an undeclared third derivation of a shared URL" ""
echo "pkgs: [ $(copy "") $(copy "" "$(printf '0%.0s' {1..64})") ]" >extra.nix
refused "a wrong digest for a shared URL" xurl
echo "pkgs: [ $(copy "") (pkgs.fetchurl { url = \"https://example.invalid/unlisted\"; sha256 = \"$(jq -r .hash "$HOME/xurl.pin")\"; }) ]" >extra.nix
refused "an unlisted URL" https://example.invalid/unlisted
pass "shared URL still refuses an unexpected derivation, a wrong digest and an unlisted URL"
echo '_: [ ]' >extra.nix
echo '{}' >acquisitions.json
cp tools.lock.json "$HOME/original"
for change in 's|github.com|example.invalid|' 's|sha256-.|sha256-X|'; do
  sed "$change" "$HOME/original" >tools.lock.json
  if admit >"$HOME/report"; then fail "changed lock accepted"; fi
  jq -e '.tools.xurl.status=="refused" and (.ok|not)' "$HOME/report"
done
pass "warm fixed output cannot authorize a different publisher or digest"
cp "$HOME/original" tools.lock.json
sed -i 's/exit 1/exit 2/' lib/tool.nix
if admit >"$HOME/report"; then fail "same hash with replacement builder"; fi
jq -e 'any(.reasons[]; contains("undeclared or changed fixed output"))' "$HOME/report"
pass "cached source alias with replacement builder fails exact derivation comparison"
cp /src/nix/lib/tool.nix lib/
jq '.policy.ages.test=100000' "$OFFICE_MANIFEST" >"$HOME/strict"
if OFFICE_MANIFEST="$HOME/strict" admit >"$HOME/report"; then fail "unused age floor"; fi
jq -e '.tools.xurl.status=="pending" and .tools.xurl.eligibleAt' "$HOME/report"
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
