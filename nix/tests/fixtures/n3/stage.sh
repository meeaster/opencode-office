# Use the production gate for the prebuilt guest's two actual OpenCode sources.
# The guest itself uses a fixture admission command and has no external network.
set -euo pipefail
mkdir "$HOME/releases"
cd "$HOME/releases"
cp -R /src/{flake.nix,flake.lock,nix,packages} .
sed -i '/^      overlays.default/i\
      homeConfigurations.personal = self.lib.mkOffice { inputs = { inherit self; }; modules = [ ./nix/template/office.nix { office.opencode.enable = true; office.tools.opencode.source = "upstream"; office.toolsLock = ./tools.lock.json; } ]; };' flake.nix
export OFFICE_MANIFEST="$HOME/release-manifest.json"
for id in old new; do
  cp "$TESTS/fixtures/n3/$id.json" tools.lock.json
  nix eval --no-update-lock-file --json "path:$PWD#homeConfigurations.personal.config.office.manifest" >"$OFFICE_MANIFEST"
  bun --no-install --no-env-file /src/nix/helper/main.ts policy admit ".#personal" --json
done
