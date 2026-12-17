owner
sed -i '2i\  office.catalog = [ "bat" ]; office.tools.bat = { bins = [ "bat" ]; floors.extra = "0.25"; hold = "0.26.1"; };' office.nix
gen=$(build)
activate
bin=$(jq -er '.tools.bat | select(.hold == .version and .floors.extra == "0.25" and .floors.catalog == "0.26.1") | .bins.bat' "$MANIFEST")
(
  cd /tmp
  echo '#!/bin/sh' >bat
  echo 'exit 99' >>bat
  chmod +x bat
  PATH=/tmp "$bin" --version | grep 0.26.1
)
test "$(readlink -f "$bin")" = "$(readlink -f "$HOME/.nix-profile/bin/bat")"
pass "two consumers, exact hold and immutable resolution from a hostile PATH"
cat >project.nix <<'EOF'
let
  office = builtins.getFlake "git+file:///src";
  pkgs = import office.inputs.nixpkgs {};
in pkgs.mkShell {
  packages = [ (pkgs.writeShellScriptBin "bat" "echo project") ];
}
EOF
nix config show --json | jq -e '.["flake-registry"].value == "" and .["nix-path"].value == []'
nix print-dev-env --impure --expr "$(cat project.nix)" >project.env
(source project.env; bash -ec '
  test "$(bat)" = project
  "$1" --version | grep 0.26.1
' bash "$bin")
pass "project dev shell overrides the interactive tool but not the applied executable"
sed -i 's/0.25/0.27/' office.nix
if build >error 2>&1; then fail "unsatisfied merged floor"; fi
grep 'extra needs >= 0.27' error
sed -i 's/0.27/0.25/;s/0.26.1/0.26.0/' office.nix
if build >error 2>&1; then fail "mismatched hold"; fi
grep 'matching hold 0.26.0' error
pass "floor and hold violations rejected"
sed -i 's/ office.tools.bat = .*//' office.nix
activate
test -x "$HOME/.nix-profile/bin/bat"
git restore office.nix
activate
test ! -e "$HOME/.nix-profile/bin/bat"
jq -e '.tools == {}' "$MANIFEST"
"$gen/activate"
test -x "$HOME/.nix-profile/bin/bat"
test "$bin" = "$(jq -r .tools.bat.bins.bat "$MANIFEST")"
pass "last-consumer withdrawal and generation rollback"
