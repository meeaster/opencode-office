owner
sed -i '2i\  office.catalog = [ "jq" "tsrs" ]; office.policy.ages.catalog = 96;' office.nix
activate
reject() {
  if OFFICE_MANIFEST=$1 office policy check >report 2>&1; then fail "unscreened pass"; fi
  cat report
  grep -F "cutover blocked" report
}
reject "$MANIFEST"
grep -F 'input office: younger than 72 hours' report
grep -F 'tsrs: age >= 96 hours' report
grep -F 'tsrs dependency 1: age >= 96 hours' report
grep -F 'UNSCREENED: Nix substituters' report
pass "real input dates, nested npm pins and unscreened status"
jq '.inputDates = {fixture:(now-73*3600|floor)} | .tools.tsrs.provenance.releaseDate = (now-95*3600|todateiso8601)' "$MANIFEST" >fixture
reject fixture
grep -F 'tsrs: younger than 96 hours' report
grep -F 'input fixture: age >= 72 hours' report
pass "stricter consumer age enforced"
jq '.tools.tsrs.provenance.releaseDate = (now-97*3600|todateiso8601)' fixture >old
reject old
grep -F '0 admission error(s)' report
pass "eligible age never implies screening"
jq '.inputDates.fixture=null | del(.tools.tsrs.provenance.releaseDate)' old >bad
reject bad
grep -F 'tsrs: missing or invalid' report
grep -F 'input fixture: missing or invalid' report
pass "unknown ages rejected"
jq 'del(.tools.tsrs.provenance.dependencies[0].hash)' old >unhashed
reject unhashed
grep -F 'tsrs dependency 1: incomplete provenance' report
pass "missing native binding integrity rejected"
