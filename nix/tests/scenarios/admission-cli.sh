owner
sed -i '2i\  office.policy.screening = true;' office.nix
activate
mkdir -p candidate/nix/policy
cp /src/flake.lock candidate/
jq '{tsrs: .tsrs}' /src/nix/policy/packages.json >candidate/nix/policy/packages.json
office policy admit candidate --screen --json >report || { cat report; fail "cold screening"; }
jq -e '.ok and ([.paths[].classes | index("screened") | numbers] | length == 1)' report
office policy admit candidate --json >check
jq -e '.ok and any(.paths[]; .evidence.sfw == "1.16.0")' check
pass "admit --screen records an independently trusted receipt accepted on the next admission"
mkdir -p collection/nix/modules/tools collection/nix/policy
cp /src/flake.lock collection/
cp /src/nix/policy/{ledger.json,ledger.sha256,packages.json,*.lock} collection/nix/policy/
cp -r /src/nix/modules/tools/opencode-drive collection/nix/modules/tools/
mkdir -p collection/nix/modules/desktop
cp -r /src/nix/modules/desktop/runtime collection/nix/modules/desktop/
office policy admit collection --json >collection-report
jq -e --slurpfile ledger /src/nix/policy/ledger.json '
  .ok and ([.paths[] | select(.classes | index("screened")) | .evidence.url] | sort) == ($ledger[0] | keys)
' collection-report
pass "every public npm and Cargo receipt maps back to a direct or transitive lock"
if office policy admit /src --json >/out/policy-admit.json; then fail "unverified publication admitted"; fi
jq -e '(.ok|not) and any(.paths[]; .evidence.kind=="github-release-api-time" and (.classes|index("age"))) and
  any(.paths[]; .evidence.kind=="first-seen-pending" and .evidence.eligibleFrom and (.classes|index("age")|not)) and
  any(.paths[]; .evidence.kind=="first-seen-pending" and .evidence.eligibleFrom and (.path|contains("awscli.amazonaws.com"))) and
  ([.reasons[] | select(startswith("https://repo.radeon.com/") and endswith("declared-unverified: AMD signing key needs independent validation"))] | length == 6) and
  any(.paths[]; .evidence.name=="@atlassian/twg-cli-linux-x64" and (.classes|index("screened"))) and
  any(.paths[]; (.path|contains("anomalyco/baku/tar.gz/")) and .evidence.kind=="forge-event" and (.classes|index("age"))) and
  all(.paths[]|select(.evidence.kind=="declared-unverified"); .classes==[])' /out/policy-admit.json
cp "$(jq -r .stateDir "$MANIFEST")/admission/first-seen.json" /out/first-seen.json
jq -e 'all(keys[]; startswith("https://repo.radeon.com/") | not)' /out/first-seen.json
pass "real collection distinguishes verified, pending and blocked pins"
source /src/nix/modules/tools/admit.bash
jq -e '.ok and (.reasons == []) and any(.paths[]; .path | contains("oven-sh/bun")) and any(.paths[]; .path | contains("pnpm/pnpm"))' "$HOME/admission.json"
pass "fixture observations: repository admission includes project release pins"
# Unsupported releases must stay blocked even with a matching, old observation.
if OFFICE_MANIFEST="$HOME/compat-manifest" office policy admit /src --json >unsupported; then fail "unsupported observer"; fi
jq -e '([.paths[]|select(.evidence.kind=="declared-unverified")]|length==6) and
  any(.paths[]; (.path|contains("awscli.amazonaws.com")) and .evidence.kind=="first-seen" and (.classes|index("age")))' unsupported
pass "fixture observations cannot admit unsupported URLs with the production helper"
