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
