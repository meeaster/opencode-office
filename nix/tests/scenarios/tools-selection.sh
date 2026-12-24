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
manifest | jq -e '.uv | .version=="99.0.0" and .recipe==null and .source=="configured"'
pass "default follows the floor, explicit stock rejects drift and a custom package wins"

sed -i '2,3d' office.nix
sed -i '2i\  office.claude = { enable = true; provision = true; acceptLicense = true; }; office.codex.enable = true;' office.nix
nix eval --offline --no-update-lock-file --json .#officeSelections.personal.tools |
  jq -e '.claude.source=="upstream" and .claude.recipe=="claude-code" and .codex.source=="nixpkgs" and .codex.recipe==null'
sed -i '2i\  office.tools.claude.source = "nixpkgs";' office.nix
manifest | jq -e '.claude.source=="nixpkgs"'
sed -i '2i\  office.opencode.enable = true;' office.nix
reject 'run office update'
sed -i '2i\  office.tools.opencode.source = "nixpkgs";' office.nix
reject 'opencode needs >= 2.5.0'
pass "provisioned Claude defaults upstream, Codex defaults stock and OpenCode needs an upstream release"

sed -i '2d' office.nix
sed -i '2i\  office.toolsLock = ./tools.lock.json; office.tools.opencode.hold = "2.5.1";' office.nix
commit discovery
nix eval --offline --no-update-lock-file --json .#officeSelections.personal >projection
jq -e '.policy.minimumReleaseAgeHours==72 and .update.system=="x86_64-linux" and
  .tools.opencode == {floors:{opencode:"2.5.0"},hold:"2.5.1",recipe:"opencode",source:"upstream"}
  and .tools.uv.source == "nixpkgs"' projection
test -r "$(jq -er .update.recipes projection)/opencode/recipe.json"
reject 'run office update'
pass "metadata-only discovery with an absent lock cannot build a profile"

cat >office.nix <<'NIX'
{ ... }: {
  home = { username = "dev"; homeDirectory = "/home/dev"; stateVersion = "26.11"; };
  office.name = "personal";
  office.catalog = [ "fd" "aws-cdk" "twg" "cargo-fframes" ];
  office.agent-desktop.enable = true;
  office.tools.fd.floors.client = "99.0.0";
}
NIX
project() { nix eval --offline --no-update-lock-file --json .#officeSelections.personal.tools; }
project | jq -e 'all(.[]; .recipe==null)'
reject 'client needs >= 99.0.0'
for id in fd aws-cdk twg cargo-fframes agent-desktop-windows; do
  sed -i "2i\\  office.tools.$id.source = \"upstream\";" office.nix
done
project | jq -e 'length==5 and all(to_entries[]; .value.recipe==.key and .value.source=="upstream")'
pass "new publisher channels require opt-in even below a floor; all five project without a lock"

cat >office.nix <<'NIX'
{ pkgs, ... }: {
  home = { username = "dev"; homeDirectory = "/home/dev"; stateVersion = "26.11"; };
  office.name = "personal";
  office.tools.imagemagick = {
    package = (pkgs.writeShellScriptBin "magick" "exit 0") // { version = "7.1.2-10"; };
    bins = [ "magick" ]; floors.fixture = "7.1.2";
  };
}
NIX
manifest | jq -e '.imagemagick.version=="7.1.2-10"'
sed -i 's/floors.fixture = "7.1.2"/floors.fixture = "7.1.2-11"/' office.nix
reject "fixture needs >= 7.1.2-11"
pass "ImageMagick numeric rebuilds satisfy the stable base floor and order numerically"
