owner
manifest() { nix eval --no-update-lock-file --json .#homeConfigurations.personal.config.office.manifest.tools; }
reject() {
  if manifest >error 2>&1; then fail "accepted $1"; fi
  grep -F "$1" error
}
sed -i '2i\  office.catalog = [ "uv" ];' office.nix
manifest | jq -e '.uv | .source == "nixpkgs" and .recipe == null and .hold == null and (.bins | has("uvx"))'
sed -i '2i\  office.tools.uv.floors.client = "99.0.0";' office.nix
reject 'run office update'
sed -i '2i\  office.tools.uv.source = "nixpkgs";' office.nix
reject 'client needs >= 99.0.0'
sed -i '2d;1s/{ lib, ... }/{ lib, pkgs, ... }/' office.nix
mkdir packages
cat >packages/uv.nix <<'NIX'
{ pkgs }: (pkgs.writeShellScriptBin "uv" "echo fixture") // { version = "99.0.0"; }
NIX
sed -i '2i\  office.tools.uv.package = import ./packages/uv.nix { inherit pkgs; };' office.nix
commit custom
manifest | jq -e '.uv | .version=="99.0.0" and .recipe==null'
pass "default follows the floor, explicit stock rejects drift and a custom package wins"

sed -i '2,3d' office.nix
sed -i '2i\  office.claude = { enable = true; provision = true; acceptLicense = true; }; office.codex.enable = true;' office.nix
manifest | jq -e '[.claude,.codex] | all(.[]; .source == "nixpkgs" and .recipe == null)'
sed -i '2i\  office.opencode.enable = true;' office.nix
reject 'run office update'
sed -i '2i\  office.tools.opencode.source = "nixpkgs";' office.nix
reject 'opencode needs >= 2.5.0'
pass "approved stock agent defaults; OpenCode in this locked input needs an upstream release"

sed -i '2d' office.nix
sed -i '2i\  office.toolsLock = ./tools.lock.json; office.tools.opencode.hold = "2.5.1";' office.nix
commit discovery
nix eval --offline --impure --json --expr '
  let
    self = builtins.getFlake (toString ./.);
    inherit (self.inputs) office;
    inherit (office.inputs) nixpkgs home-manager;
    pkgs = import nixpkgs { overlays = [ office.overlays.default ]; };
    select = import (office + "/nix/lib/tool-selection.nix") { inherit pkgs home-manager; };
  in select { inputs = self.inputs // { inherit self; }; modules = [ ./office.nix ]; }
' >projection
jq -e '.policy.minimumReleaseAgeHours==72 and .update.system=="x86_64-linux" and
  .tools.opencode == {floors:{opencode:"2.5.0"},hold:"2.5.1",recipe:"opencode",source:"upstream"}
  and .tools.uv.source == "nixpkgs"' projection
test -r "$(jq -er .update.recipes projection)/opencode/recipe.json"
reject 'run office update'
pass "metadata-only discovery with an absent lock cannot build a profile"
