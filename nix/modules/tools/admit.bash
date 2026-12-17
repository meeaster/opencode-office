# Functional fixtures use a private simulated observation ledger. The real
# admission scenario separately requires pending and blocked paths.
empty=$(nix build --no-link --no-update-lock-file --print-out-paths "$OFFICE#checks.x86_64-linux.empty")
jq --arg state "$HOME/compat-fixture" '.stateDir=$state' "$empty/home-files/.local/share/office/current.json" >"$HOME/compat-manifest"
bun --no-install "$TESTS/fixtures/admission/state.mjs" "$HOME/compat-manifest" releases
OFFICE_MANIFEST="$HOME/compat-manifest" \
  bun --no-install --no-env-file --preload "$TESTS/fixtures/admission/observer.mjs" /src/nix/helper/main.ts policy admit /src --json >"$HOME/admission.json" ||
  { jq .reasons "$HOME/admission.json"; fail "fixture collection admission required"; }
jq -e .ok "$HOME/admission.json"
pass "fixture observations: simulated collection admission for functional checks"
