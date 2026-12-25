# Disposable controller and owner repository. No time or publisher fixtures.
trusted=$(nix build --no-update-lock-file --no-link --print-out-paths /src#checks.x86_64-linux.empty)
helper="$trusted/home-path/bin/office"
repo=file:///home/dev/source
jq --arg repo "$repo" '.policy.sources.flakes += [$repo,"file:///home/dev/copy"] |
  .stateDir="/home/dev/test-state"' "$trusted/home-files/.local/share/office/current.json" >untrusted
jq --arg repo "$repo" '.policy.ownerRepositories=[$repo]' untrusted >controller
export OFFICE_MANIFEST="$HOME/controller"
git init -q source
(cd source; echo owned >module; commit initial)
rev=$(git -C source rev-parse HEAD)
hash=$(nix flake prefetch --offline --json "git+$repo?rev=$rev" | jq -er .hash)
mkdir candidate
jq -n --arg url "$repo" --arg rev "$rev" --arg narHash "$hash" '{
  version:7,root:"root",nodes:{root:{inputs:{demo:"demo"}},demo:{flake:false,locked:{type:"git",$url,$rev,$narHash}}}
}' >candidate/flake.lock
reject() {
  if "$helper" policy admit candidate#demo --json >"/out/$1.json"; then fail "$1"; fi
  jq -e --arg reason "input demo: $2" '.reasons==[$reason] and .tools=={}' "/out/$1.json"
}
# The candidate names the repository as its own, and the removed review file binds the exact revision.
echo '{ outputs = _: { homeConfigurations.demo.config.office.policy.ownerRepositories = [ "file:///home/dev/source" ]; }; }' >candidate/flake.nix
mkdir -p .local/state/office
jq -n --arg key "$repo#$rev" --arg hash "$hash" '{($key):$hash}' >.local/state/office/owner-inputs.json
chmod 600 .local/state/office/owner-inputs.json
OFFICE_MANIFEST="$HOME/untrusted" reject self "younger than 72 hours"
pass "a candidate cannot name its own owner repository; the old review file grants nothing"
"$helper" policy admit candidate --json >/out/accepted.json
jq -e '.ok and any(.paths[]; .evidence.kind=="owner-repository" and (.classes|index("age")|not))' /out/accepted.json
jq --slurpfile lock candidate/flake.lock '.lockedInputs={demo:$lock[0].nodes.demo.locked}' controller >applied
OFFICE_MANIFEST=$PWD/applied "$helper" policy check --json >/out/check.json
jq -e '.ok and any(.paths[]; .evidence.kind=="owner-repository")' /out/check.json
cp candidate/flake.lock original
(cd source; echo next >module; commit next)
next=$(git -C source rev-parse HEAD)
next_hash=$(nix flake prefetch --offline --json "git+$repo?rev=$next" | jq -er .hash)
jq --arg rev "$next" --arg hash "$next_hash" '.nodes.demo.locked |= (.rev=$rev | .narHash=$hash)' original >candidate/flake.lock
"$helper" policy admit candidate --json >/out/next.json
jq -e --arg rev "$next" '.ok and any(.paths[]; .evidence.kind=="owner-repository" and .evidence.rev==$rev)' /out/next.json
pass "owner repository commits qualify at once in audit and applied diagnostics"
cp -R source copy
jq '.nodes.demo.locked.url="file:///home/dev/copy"' original >candidate/flake.lock
reject copy "younger than 72 hours"
jq --arg rev "$next" '.nodes.demo.locked.rev=$rev' original >candidate/flake.lock
reject stale "locked Git revision has different contents"
(cd source; git checkout -qb side; echo side >module; commit side; git checkout -q main)
side=$(git -C source rev-parse side)
side_hash=$(nix flake prefetch --offline --json "git+$repo?rev=$side" | jq -er .hash)
jq --arg rev "$side" --arg hash "$side_hash" '.nodes.demo.locked |= (.rev=$rev | .narHash=$hash)' original >candidate/flake.lock
reject unreachable "local Git revision not reachable from HEAD"
pass "another source, a mismatched hash and a revision outside HEAD are refused before profile evaluation"
