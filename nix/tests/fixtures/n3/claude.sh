# Fixture selection, real npm publisher and cold screening. The stock vendor
# download has no verified release authority in this collection.
set -euo pipefail
target=$PWD/tools.lock.json
mkdir "$HOME/claude-release"
cd "$HOME/claude-release"
cp -R /src/{flake.nix,flake.lock,nix,packages} .
sed -i '/^      overlays.default/i\
      homeConfigurations.controller = self.lib.mkOffice { inputs = { inherit self; }; modules = [ ./nix/template/office.nix { office.policy.screening = true; } ]; };\
      homeConfigurations.personal = self.lib.mkOffice { inputs = { inherit self; }; modules = [ ./nix/template/office.nix ./selected.nix ]; };\
      officeSelections.personal = self.lib.toolSelection { inputs = { inherit self; }; modules = [ ./nix/template/office.nix ./selected.nix ]; };' flake.nix
cat >selected.nix <<'NIX'
{
  office.toolsLock = ./tools.lock.json;
  office.claude = { enable = true; provision = true; acceptLicense = true; };
  office.tools.claude = { source = "upstream"; hold = "2.1.331"; };
}
NIX
if [[ $1 == agents ]]; then
  sed -i '$i\  office.opencode.enable = true;\n  office.tools.opencode.hold = "2.5.1";' selected.nix
fi
git init -q
commit reviewed
export OFFICE_MANIFEST="$HOME/controller.json"
helper() { bun --no-install --no-env-file /src/nix/helper/main.ts "$@"; }
nix eval --offline --no-update-lock-file --json .#homeConfigurations.controller.config.office.manifest >"$OFFICE_MANIFEST"
helper policy admit .#controller --json
build controller
nix eval --offline --no-update-lock-file --json .#officeSelections.personal >"$HOME/selection"
OFFICE_MANIFEST="$HOME/selection" helper update --lock >"$target"
cp "$target" .
commit proposal
helper policy admit .#personal --json >"$HOME/claude-admit" || { jq .reasons "$HOME/claude-admit"; fail "Claude admission"; }
jq -e '.ok and any(.paths[]; (.classes|index("staged")) and (.classes|index("screened")))' "$HOME/claude-admit"
# Prepare the wrapper dependencies before the offline transaction fixture.
if [[ $1 == claude ]]; then build; fi
