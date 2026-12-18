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
  any(.paths[]; .evidence.kind=="upstream-publication" and (.path|contains("awscli.amazonaws.com"))) and
  ([.paths[] | select((.path|startswith("https://repo.radeon.com/")) and .evidence.kind=="upstream-publication")] | length == 6) and
  any(.paths[]; .evidence.name=="@atlassian/twg-cli-linux-x64" and (.classes|index("screened"))) and
  any(.paths[]; (.path|contains("anomalyco/baku/tar.gz/")) and .evidence.kind=="forge-event" and (.classes|index("age"))) and
  all(.paths[]|select(.evidence.kind=="declared-unverified"); .classes==[])' /out/policy-admit.json
cp "$(jq -r .stateDir "$MANIFEST")/admission/first-seen.json" /out/first-seen.json
jq -e '[keys[]|select(startswith("https://repo.radeon.com/"))]|length==6' /out/first-seen.json
pass "real collection distinguishes verified, pending and blocked pins"
source /src/nix/modules/tools/admit.bash
jq -e '.ok and (.reasons == []) and any(.paths[]; .path | contains("oven-sh/bun")) and any(.paths[]; .path | contains("pnpm/pnpm"))' "$HOME/admission.json"
pass "fixture observations: repository admission includes project release pins"
# Unlike the functional fixture, the production verifier rechecks the AMD index.
OFFICE_MANIFEST="$HOME/compat-manifest" office policy admit /src --json >rechecked
jq -e '.ok and ([.paths[]|select((.path|contains("repo.radeon.com/")) and .evidence.kind=="upstream-publication" and (.classes|index("age")))]|length==6) and
  any(.paths[]; (.path|contains("awscli.amazonaws.com")) and .evidence.kind=="upstream-publication" and (.classes|index("age")))' rechecked
pass "production verifier reconfirms AMD and AWS against simulated observation times"
