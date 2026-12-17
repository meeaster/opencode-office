owner
sed -i '2i\  office.catalog = [ "jq" "tsrs" ]; office.policy.ages.catalog = 96;' office.nix
activate
reject() {
  if OFFICE_MANIFEST=$1 office policy check >report 2>&1; then fail "missing protection accepted"; fi
  grep -F 'REJECT:' report
}
reject "$MANIFEST"
grep -F 'input office: missing independent Git age evidence' report
grep -E 'tsrs .*source-approved, locked, age, screened.*registry-publish-time' report
grep -E 'tsrs dependency 1 .*source-approved, locked, age, screened.*registry-publish-time' report
grep -F $'Nix substituters\tsigned-cache' report
if grep -F 'commit-time' report; then fail "used commit time"; fi
pass "no independent age for disposable input; nested npm screened and cache signatures separate"

# This fixture uses only the actual independently witnessed upstream locks.
jq '.lockedInputs = (input.nodes | del(.root) | map_values(.locked)) | .tools.tsrs.provenance.releaseDate = (now-95*3600|todateiso8601)' "$MANIFEST" /src/flake.lock >fixture
reject fixture
grep -F 'tsrs: younger than 96 hours' report
grep -E 'input nixpkgs.*age.*forge-event' report
pass "stricter consumer age enforced"
jq '.tools.tsrs.provenance.releaseDate = (now-97*3600|todateiso8601)' fixture >old
OFFICE_MANIFEST=$PWD/old office policy check --json >report
jq -e '.ok and .reasons == [] and (.blocked|length>0) and
  all(.paths[]; (.classes|length>0)) and
  ([.paths[]|select(.classes|index("screened"))]|length==2)' report
jq 'del(.tools.tsrs.provenance.releaseDate)' old >bad
jq '.tools.tsrs.provenance.hash = ("sha512-" + ("A"*86) + "==")' old >tampered
reject tampered
grep -F 'tsrs: missing or mismatched ledger entry' report
pass "all protections pass; eligible age never implies screening"
jq '.lockedInputs.fixture = .lockedInputs.nixpkgs | .lockedInputs.fixture.rev = ("b"*40) | .lockedInputs.fixture.lastModified=1' bad >unknown
reject unknown
grep -F 'tsrs: missing or invalid' report
grep -F 'input fixture: missing independent Git age evidence' report
pass "unknown ages rejected despite backdated lastModified"
jq 'del(.tools.tsrs.provenance.dependencies[0].hash)' old >unhashed
reject unhashed
grep -F 'tsrs dependency 1: incomplete provenance' report
pass "missing native binding integrity rejected"
