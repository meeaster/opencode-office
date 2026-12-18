# REAL: reviewed self-hosted collection with its actual locked nixpkgs/HM.
# Separate profiles so a missing publisher proof cannot mask another result.
mkdir config
cd config
cp -R /src/{flake.nix,flake.lock,nix,packages} .
sed -i '/^      overlays.default/i\
      homeConfigurations = builtins.mapAttrs (_: self.lib.mkOffice) (import ./profiles.nix self);\
      officeSelections = builtins.mapAttrs (_: self.lib.toolSelection) (import ./profiles.nix self);' flake.nix
cat >profiles.nix <<'NIX'
self: let
  mk = mod: { inputs = { inherit self; }; modules = [ ./nix/template/office.nix mod ]; };
  tool = id: options: mk {
    office = options // {
      toolsLock = ./tools.lock.json;
      tools.${id}.source = "upstream";
    };
  };
in {
  controller = mk { office.policy.screening = true; };
  opencode = tool "opencode" { opencode.enable = true; };
  codex = tool "codex" { codex.enable = true; };
  claude = tool "claude" { claude = { enable = true; provision = true; acceptLicense = true; }; };
} // builtins.listToAttrs (map (id: { name = id; value = tool id { catalog = [ id ]; }; })
  [ "uv" "pnpm" "ghui" "terragrunt" ])
NIX
git init -q
commit reviewed
office_cli() { bun --no-install --no-env-file /src/nix/helper/main.ts "$@"; }
export OFFICE_MANIFEST="$HOME/controller"
nix eval --offline --no-update-lock-file --json .#homeConfigurations.controller.config.office.manifest >"$OFFICE_MANIFEST"
office_cli policy admit .#controller --json >/out/controller.json || { jq .reasons /out/controller.json; fail controller; }
# Prepare the reviewed controller and stock build dependencies, not tool payloads.
nix build --no-link --no-update-lock-file .#homeConfigurations.controller.activationPackage
nix build --no-link --impure --expr 'with (builtins.getFlake "git+file:///src").inputs.nixpkgs.legacyPackages.x86_64-linux; [ stdenvNoCC patchelf stdenv.cc.cc.lib alsa-lib procps ripgrep bubblewrap socat ]'
build_tool() {
  nix build --offline --option substitute false --no-link --print-out-paths --no-update-lock-file \
    "path:$snapshot#homeConfigurations.$id.config.office.tools.$id.exposed"
}
successes=0
for id in opencode codex claude uv pnpm ghui terragrunt; do
  echo "REAL: $id"
  rm -f tools.lock.json
  nix eval --offline --no-update-lock-file --json ".#officeSelections.$id" >"$HOME/selection"
  OFFICE_MANIFEST="$HOME/selection" office_cli update --lock >"/out/$id.lock.json"
  cp "/out/$id.lock.json" tools.lock.json
  git add tools.lock.json
  snapshot=$(nix-store --add "$PWD")
  report="/out/$id.json"
  if ! office_cli policy admit "$snapshot#$id" --json >"$report"; then
    jq .reasons "$report"
    jq -e --arg id "$id" 'select(.ok==false) | .tools[$id] | select(.status=="refused" or .status=="pending") | .reason' "$report"
    grep -Eq 'no verified publication|missing evidence|younger than|independent validation|no approved source checksum verifier' "$report" || fail "unexpected refusal: $id"
    echo "REAL REFUSAL: $id"
    continue
  fi
  jq -e --arg id "$id" '.ok and .tools[$id].status=="admitted" and
    any(.paths[]; (.classes|index("staged")) and
      (if $id=="pnpm" or $id=="claude" then (.classes|index("screened")) and .evidence.receipt else true end))' "$report"
  package=$(build_tool)
  test "$package" = "$(build_tool)"
  exe=$(nix eval --offline --no-update-lock-file --raw "path:$snapshot#homeConfigurations.$id.config.office.manifest.tools.$id.bins.$id")
  test "$exe" = "$package/bin/$id"
  version=$(jq -er '.tools | to_entries | select(length==1) | .[0] | .value.version' tools.lock.json)
  "$exe" --version | grep -F "$version"
  case $id in
    uv) printf '[project]\nname="demo"\nversion="1.2.3"\nrequires-python=">=3.12"\n' >pyproject.toml; "$exe" version --offline --short | grep -Fx 1.2.3; "$package/bin/uvx" --help >/dev/null ;;
    pnpm) "$exe" config get registry | grep 'https://' ;;
    codex) "$exe" completion bash >"$HOME/completion"; grep -q codex "$HOME/completion" ;;
    terragrunt) echo "inputs = { answer = 42 }" >terragrunt.hcl; "$exe" hcl validate ;;
    *) OPENCODE_DISABLE_MODELS_FETCH=1 "$exe" --help >"$HOME/help"; test -s "$HOME/help" ;;
  esac
  pass "REAL: $id $version admitted, selected executable and offline replay $package"
  ((++successes))
done
[[ $successes == 7 ]] || fail "only $successes of 7 real releases passed"
