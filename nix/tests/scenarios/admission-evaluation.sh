owner
cat >bad.nix <<'NIX'
{ pkgs, ... }: {
  office.tools.demo = {
    bins = [ "jq" ]; floors.demo = "0";
    package = pkgs.jq;
    provenance = {
      source = "upstream-release";
      version = pkgs.jq.version;
      url = "https://example.invalid/never";
      releaseDate = "2020-01-01T00:00:00Z";
      hash = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    };
  };
}
NIX
sed -i 's|modules = \[ ./office.nix \];|modules = [ ./office.nix ./bad.nix ];|' flake.nix
commit eval
reject() {
  if nix eval --no-update-lock-file --raw .#homeConfigurations.personal.activationPackage.drvPath >log 2>&1; then fail "accepted bad provenance"; fi
  grep -F 'office.policy: unapproved source' log || { cat log; fail "wrong evaluation failure"; }
}
reject
sed -i 's|https://example.invalid/never|https://github.com/anomalyco/opencode/releases/download/test/asset|' bad.nix
reject
sed -i '/hash =/a\      metadata = "https://example.invalid/metadata";' bad.nix
reject
pass "approved GitHub prefix and metadata cannot replace a collection declaration"
sed -i '/hash =/d' bad.nix
reject
sed -i '/releaseDate =/d' bad.nix
reject
pass "evaluation refuses unapproved release and incomplete provenance without realization"
# Synthetic lock for evaluation only. Neither runtime is fetched or built.
cat >bad.nix <<'NIX'
{ config, ... }: {
  office.baku = { enable = true; wslHip = true; };
  office.desktop.enable = true;
}
NIX
pins() {
  nix eval --offline --impure --json --expr '
    let o = (builtins.getFlake (toString ./.)).homeConfigurations.personal.config.office;
    in {
      tools = builtins.mapAttrs (_: t: t.provenance) o.tools;
      manifest = builtins.mapAttrs (_: t: t.provenance) o.manifest.tools;
      runtime = o.tools.baku.exposed.provenance;
    }'
}
pins >"$HOME/packaged"
jq -e '.tools == .manifest and (.tools.baku.dependencies | length == 8) and
  (.tools["cargo-xwin"].dependencies | length == 1 and (.[0].url | contains("anomalyco/rune/")))' "$HOME/packaged"
jq '{version:1,tools:(.tools | map_values({
  version:"9.8.7",published:.releaseDate,systems:{"x86_64-linux":{
    url:(.version as $v | .url | split($v) | join("9.8.7")),hash:"sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="
  }}}))}' "$HOME/packaged" >tools.lock.json
sed -i '2i\  office.toolsLock = ./tools.lock.json; office.tools.baku.source = "upstream"; office.tools.cargo-xwin.source = "upstream";' bad.nix
commit companions
pins >"$HOME/upstream"
jq -e --slurpfile packaged "$HOME/packaged" '
  .tools == .manifest and .runtime == .tools.baku and
  (.tools | all(.[]; .version == "9.8.7" and .hash)) and
  (.tools | map_values(.dependencies)) == ($packaged[0].tools | map_values(.dependencies))' "$HOME/upstream"
pass "packaged and upstream tools and manifest agree on exact HIP and Rune dependencies; Baku wrapper follows its lock"
# The host wrapper only supplies bin/ba. Evaluating Desktop must not
# require a second exposed definition or look for the skill there.
sed -i '1s/config,/config, pkgs,/; $d' bad.nix
cat >>bad.nix <<'NIX'
  office.tools.baku.exposed = pkgs.writeShellScriptBin "ba" ''
    exec ${config.office.tools.baku.package}/bin/ba "$@"
  '';
}
NIX
nix eval --offline --impure --json --expr '
  let h = (builtins.getFlake (toString ./.)).homeConfigurations.personal;
      o = h.config.office;
  in {
    generation = h.activationPackage.drvPath;
    launcher = o.manifest.tools.baku.bins.ba;
    runtime = o.tools.baku.package.outPath;
    skill = o.agent.skills.baku.source;
    check = o.checks.baku;
  }' | jq -e '(.generation | endswith(".drv")) and .launcher != (.runtime+"/bin/ba") and
    .skill == (.runtime+"/runtime/skills/baku") and (.launcher as $ba | .check | contains($ba))'
git restore bad.nix
pass "Desktop generation, HIP check and Baku skill resolve with a launcher-only owner override"
sed -i '2i\  office.tools.baku.companions = [ { source = "upstream-release"; version = "1"; url = "https://example.invalid/unreviewed"; } ];' bad.nix
reject
git restore bad.nix
sed -i '2i\  office.tools.baku.provenance = config.office.tools.baku.package.provenance // { dependencies = config.office.tools.baku.companions; };' bad.nix
if pins >log 2>&1; then fail "accepted altered recipe dependencies"; fi
grep -F 'upstream requires the locked package and provenance' log
git restore bad.nix
# Give the wrong derivation the exact locked metadata to isolate the package check.
jq '.tools["cargo-xwin"] | del(.dependencies)' "$HOME/upstream" >xwin.json
git add xwin.json
sed -i '2i\  office.tools.cargo-xwin.package = config.office.tools.cargo-xwin.stock // { version = "9.8.7"; provenance = builtins.fromJSON (builtins.readFile ./xwin.json); };' bad.nix
if pins >log 2>&1; then fail "accepted packaged override for a locked tool"; fi
grep -F 'upstream requires the locked package and provenance' log
pass "recipe approval excludes unreviewed companions and rejects altered provenance and package overrides"
mkdir -p "$HOME/coverage/tools"
cp -r /src/nix/policy "$HOME/coverage/"
cp -r /src/nix/modules/tools/opencode-drive "$HOME/coverage/tools/"
cd "$HOME/coverage"
check() {
  nix eval --impure --json --expr 'let lib = (builtins.getFlake "/src").inputs.nixpkgs.lib;
    in (import ./policy/coverage.nix { inherit lib; }).npm ./tools/opencode-drive/package-lock.json'
}
check | grep true
sed -i '0,/sha512-/s//sha512-X/' tools/opencode-drive/package-lock.json
if check >log 2>&1; then fail "accepted altered npm bytes"; fi
grep 'mismatched Socket Firewall ledger entry' log
cp /src/nix/modules/tools/opencode-drive/package-lock.json tools/opencode-drive/package-lock.json
check | grep true
jq '.[input.packages["node_modules/@effect/platform-node"].resolved].verdict = "blocked"' policy/ledger.json tools/opencode-drive/package-lock.json >ledger
mv ledger policy/ledger.json
if check >log 2>&1; then fail "accepted altered ledger"; fi
grep 'mismatched Socket Firewall ledger entry' log
pass "transitive lock and ledger mutations fail evaluation before package fetch"
