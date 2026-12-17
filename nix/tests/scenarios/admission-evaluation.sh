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
sed -i '0,/allowed/s//blocked/' policy/ledger.json
if check >log 2>&1; then fail "accepted altered ledger"; fi
grep 'modified admission ledger' log
pass "transitive lock and ledger mutations fail evaluation before package fetch"
