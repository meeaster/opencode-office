owner
sed -i '1s/{ lib, ... }/{ lib, pkgs, inputs, ... }/;2i\  office.catalog = builtins.attrNames (import (inputs.office + "/nix/modules/tools/catalog.nix") { inherit pkgs; });' office.nix
nix eval --no-update-lock-file --json .#homeConfigurations.personal.config.office.manifest.tools > tools.json
jq -r 'to_entries[] | [.key,.value.version,.value.provenance.source,(.value.bins|keys|join(","))] | @tsv' tools.json
jq -e 'length >= 59 and all(.[]; (.version | length > 0) and .provenance.version == .version and (.provenance.source == "nixpkgs" or (.provenance.releaseDate and .provenance.hash and .provenance.url)))' tools.json
pass "whole catalog resolves with versions and provenance"
activate
jq -r '.tools[].bins | to_entries[] | [.key,.value] | @tsv' "$MANIFEST" >bins
test -s bins
while read -r name bin; do
  case "$name" in
    go|gitleaks|flux|kind|helm|k9s|tflint|twg) args=(version) ;;
    ffmpeg|ffprobe|kubeconform) args=(-version) ;;
    termctrl|cargo-fframes|opencode-drive|agent-browser|ghui|tsrs-lint) args=(--help) ;;
    openwiki) args=(--version) ;;
    *) args=(--version) ;;
  esac
  echo "Running $name"
  timeout 30 "$bin" "${args[@]}" > output 2>&1 || { cat output; fail "$name"; }
  head -n 2 output
  pass "$name"
done < bins
rustc --target x86_64-pc-windows-msvc --crate-type lib -o test.rlib - <<< 'pub fn answer()->u8 {42}'
test -s test.rlib
pass "Rust cross-target standard library"
