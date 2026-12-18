#!/usr/bin/env bash
set -euo pipefail
cd "$HOME"
export OFFICE=git+file:///src TESTS=/src/nix/tests
export PATH="$HOME/.nix-profile/bin:$PATH"
export MANIFEST="$HOME/.local/share/office/current.json"
git config --global user.name fixture
git config --global user.email fixture@example.invalid
git config --global init.defaultBranch main
no_removed_tools() {
  jq -e '.tools | has("openwiki") or has("terminal-control") | not' "$MANIFEST"
  for bin in termctrl openwiki; do
    if command -v "$bin"; then fail "removed executable $bin"; fi
  done
  pass "neither intentionally removed tool is delivered"
}
# Disposable scenario HOME only. Never exported to the collection ledger.
fixture_admit() {
  local -x FIXTURE_REALIZES=$1
  # shellcheck source=/dev/null
  source /src/nix/modules/tools/admit.bash
}
fixture_images() {
  bun --no-install "$TESTS/fixtures/admission/state.mjs" "$1" images
}
pass() { echo "PASS: $*"; }
fail() { echo "FAIL: $*" >&2; exit 1; }
commit() { git add -A; git commit -qm "$1"; }
owner() {
  mkdir "$HOME/office-config"
  cd "$HOME/office-config"
  nix flake init -t "$OFFICE"
  git init -q
  # Trust the two disposable Git sources explicitly, never a wildcard or host checkout.
  sed -i '/^      profiles = {/i\      local = { office.policy.sources.flakes = [ "file:///src" "file:///home/dev/ticker" ]; };
    s/^      profiles = {/      profiles = builtins.mapAttrs (_: args: args \/\/ { modules = [ local ] ++ args.modules; }) {/' flake.nix
  commit template
  nix flake lock --override-input office "$OFFICE"
  commit lock
}
# Fixture lock, genuine admission of its release before any consumer build.
with_opencode() {
  (source "$TESTS/fixtures/n3/stage.sh" new)
  cp "$TESTS/fixtures/n3/new.json" tools.lock.json
  git add tools.lock.json
  sed -i '2i\  office.toolsLock = ./tools.lock.json;' "${1:-office.nix}"
}
third_party() {
  cp -R "$TESTS/fixtures/third-party" "$HOME/ticker"
  (cd "$HOME/ticker"; git init -q; commit v1)
  sed -i "2i\\  inputs.ticker.url = \"git+file://$HOME/ticker\";" flake.nix
  sed -i "s|modules = \\[ ./office.nix \\];|modules = [ ./office.nix inputs.ticker.homeModules.default ./local.nix ];|" flake.nix
  echo "{ office.ticker.enable = true; }" >local.nix
  git add -A
  nix flake lock
  commit ticker
}
build() { nix build --no-update-lock-file --no-link --print-out-paths ".#homeConfigurations.${1:-personal}.activationPackage"; }
activate() {
  local gen
  gen=$(build "${1:-personal}") || return 1
  "$gen/activate" || return 1
  hash -r
}
hm() { nix run --no-update-lock-file "$OFFICE#home-manager" -- "$@"; }
if [[ $# != 1 ]]; then fail "expected one scenario"; fi
if [[ -n $VM_POLICY ]]; then
  # Probe as the guest launcher user. A mapped device can still reject KVM_CREATE_VM.
  if [[ -z $TCG_REASON ]]; then
    qemu=$(nix build --no-link --no-update-lock-file --print-out-paths --impure --expr \
      '(builtins.getFlake "git+file:///src").inputs.nixpkgs.legacyPackages.x86_64-linux.qemu.out')
    if ! timeout 10 "$qemu/bin/qemu-system-x86_64" -machine accel=kvm -cpu host \
      -nodefaults -display none -S -monitor stdio <<<quit >/dev/null; then
      [[ $VM_POLICY != kvm ]] || fail "KVM required but QEMU could not initialize it"
      TCG_REASON="QEMU KVM probe failed"
    fi
  fi
  if [[ -n $TCG_REASON ]]; then
    export VM_ACCEL=tcg
    echo "VM accel: tcg ($TCG_REASON)"
  else
    export VM_ACCEL=kvm
    echo "VM accel: kvm"
  fi
fi
if [[ $1 == eval ]]; then
  nix flake check --no-update-lock-file --no-build "$OFFICE"
elif [[ $1 == extra:* ]]; then
  export NIX_OFFICE_EXTRA=/extra
  # shellcheck source=/dev/null
  source "/extra/${1#extra:}.sh"
else
  # shellcheck source=/dev/null
  source "$TESTS/scenarios/$1.sh"
fi
echo "PASS scenario $1"
