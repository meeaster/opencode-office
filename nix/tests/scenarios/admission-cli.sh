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
office policy admit /src --json >/out/policy-admit.json || { jq .reasons /out/policy-admit.json; fail "collection admission"; }
jq -e '.ok and (.reasons == []) and any(.paths[]; .path | contains("oven-sh/bun")) and any(.paths[]; .path | contains("pnpm/pnpm"))' /out/policy-admit.json
pass "repository admission includes project release pins"
