# The staged collection is trusted test code. Refuse acquisition without its admission gate.
bun --no-install --no-env-file /src/nix/helper/main.ts policy admit /src --json >"$HOME/admission.json" || fail "collection admission required"
jq -e .ok "$HOME/admission.json"
source "$TESTS/scenarios/tools-compat-machine.sh"
