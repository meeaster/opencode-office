# Use the trusted collection's empty profile for the policy defaults. The
# candidate needs no pre-existing activation or owner data.
empty=$(nix build --no-link --no-update-lock-file --print-out-paths "$OFFICE#checks.x86_64-linux.empty")
OFFICE_MANIFEST="$empty/home-files/.local/share/office/current.json" \
  bun --no-install --no-env-file /src/nix/helper/main.ts policy admit /src --json >"$HOME/admission.json" ||
  { cat "$HOME/admission.json"; fail "collection admission required"; }
jq -e .ok "$HOME/admission.json"
