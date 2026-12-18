fixture_admit AWS
owner
sed -i '1s/{ lib, ... }/{ lib, pkgs, inputs, ... }/;2i\  office.catalog = builtins.attrNames (import (inputs.office + "/nix/modules/tools/catalog.nix") { inherit pkgs; });' office.nix
nix eval --no-update-lock-file --json .#homeConfigurations.personal.config.office.manifest.tools > tools.json
jq -r 'to_entries[] | [.key,.value.version,.value.provenance.source,(.value.bins|keys|join(","))] | @tsv' tools.json
jq -e 'length == 56 and all(.[]; (.version | length > 0) and .provenance.version == .version and (.provenance.source == "nixpkgs" or (.provenance.releaseDate and .provenance.hash and .provenance.url)))' tools.json
pass "whole catalog resolves with versions and provenance"
# Count valid paths before realization, not log lines (which include retries
# and omit quiet substitutions). Root only the last successful realization.
export LC_ALL=C
nix path-info --all | sort -u >before
start=$SECONDS
gen=$(nix build --keep-going --no-update-lock-file --out-link "$NIX_CACHE_HOME/catalog" --print-out-paths .#homeConfigurations.personal.activationPackage)
elapsed=$((SECONDS-start))
nix-store -qR "$gen" | sort -u >closure
comm -13 before closure >added
jq -n --arg generation "$gen" --argjson total "$(wc -l <closure)" --argjson added "$(wc -l <added)" --argjson seconds "$elapsed" \
  '{generation:$generation,paths:$total,new:$added,reused:($total-$added),buildSeconds:$seconds}' | tee /out/catalog-cache.json
"$gen/activate"
hash -r
no_removed_tools
export CHECKPOINT_DISABLE=1 SAM_CLI_TELEMETRY=0 WRANGLER_SEND_METRICS=false
jq -r '.tools[].bins | to_entries[] | [.key,.value] | @tsv' "$MANIFEST" >bins
test -s bins
failed=()
while read -r name bin; do
  case "$name" in
    flux) args=(version --client) ;;
    go|gitleaks|kind|helm|k9s|zig) args=(version) ;;
    ffmpeg|ffprobe) args=(-version) ;;
    kubeconform) args=(-v) ;;
    cargo-fframes|opencode-drive|agent-browser|ghui|tsrs-lint) args=(--help) ;;
    *) args=(--version) ;;
  esac
  echo "Running $name"
  if ! timeout 30 "$bin" "${args[@]}" </dev/null >output 2>&1 || ! test -s output || grep -Fq 'ERROR Raw mode' output; then
    cat output
    failed+=("$name")
    continue
  fi
  head -n 2 output
  pass "$name"
done < bins
rustc --target x86_64-pc-windows-msvc --crate-type lib -o test.rlib - <<< 'pub fn answer()->u8 {42}'
test -s test.rlib
pass "Rust cross-target standard library"
if (( ${#failed[@]} )); then fail "unusable commands: ${failed[*]}"; fi
