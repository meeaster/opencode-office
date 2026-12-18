# Disposable controller and owner review. No time or publisher fixtures.
trusted=$(nix build --no-update-lock-file --no-link --print-out-paths /src#checks.x86_64-linux.empty)
helper="$trusted/home-path/bin/office"
export OFFICE_MANIFEST="$HOME/controller"
repo=file:///home/dev/source
jq --arg repo "$repo" '.policy.sources.flakes += [$repo,"file:///home/dev/copy"] |
  .stateDir="/home/dev/test-state"' "$trusted/home-files/.local/share/office/current.json" >"$OFFICE_MANIFEST"
git init -q source
(cd source; echo reviewed >module; commit initial)
rev=$(git -C source rev-parse HEAD)
hash=$(nix flake prefetch --offline --json "git+$repo?rev=$rev" | jq -er .hash)
mkdir candidate
jq -n --arg url "$repo" --arg rev "$rev" --arg narHash "$hash" '{
  version:7,root:"root",nodes:{root:{inputs:{demo:"demo"}},demo:{flake:false,locked:{type:"git",$url,$rev,$narHash}}}
}' >candidate/flake.lock
review=$HOME/.local/state/office/owner-inputs.json
mkdir -p "$(dirname "$review")"
jq -n --arg key "$repo#$rev" --arg hash "$hash" '{($key):$hash}' >candidate/owner-inputs.json
reject() {
  if "$helper" policy admit candidate#demo --json >"/out/$1.json"; then fail "$1"; fi
  jq -e --arg reason "input demo: $2" '.reasons==[$reason] and .tools=={}' "/out/$1.json"
}
reject self "younger than 72 hours"
install -m600 candidate/owner-inputs.json "$review"
"$helper" policy admit candidate --json >/out/accepted.json
jq -e '.ok and any(.paths[]; .evidence.kind=="owner-reviewed" and (.classes|index("age")|not))' /out/accepted.json
jq --slurpfile lock candidate/flake.lock '.lockedInputs={demo:$lock[0].nodes.demo.locked}' "$OFFICE_MANIFEST" >applied
OFFICE_MANIFEST=$PWD/applied "$helper" policy check --json >/out/check.json
jq -e '.ok and any(.paths[]; .evidence.kind=="owner-reviewed")' /out/check.json
pass "reviewed Git input accepted immediately in audit and applied diagnostics, candidate review ignored"
cp candidate/flake.lock original
cp -R source copy
jq '.nodes.demo.locked.url="file:///home/dev/copy"' original >candidate/flake.lock
reject copy "younger than 72 hours"
(cd source; git commit --allow-empty -qm same)
jq --arg rev "$(git -C source rev-parse HEAD)" '.nodes.demo.locked.rev=$rev' original >candidate/flake.lock
reject revision "younger than 72 hours"
(cd source; echo unreviewed >module; commit changed)
changed=$(git -C source rev-parse HEAD)
jq --arg rev "$changed" '.nodes.demo.locked.rev=$rev' original >candidate/flake.lock
reject changed "younger than 72 hours"
# Even a mistaken independent binding to the old warm NAR must fail.
jq -n --arg key "$repo#$changed" --arg hash "$hash" '{($key):$hash}' >"$review"
reject stale "reviewed Git revision has different contents"
install -m600 candidate/owner-inputs.json "$review"
jq --arg hash "$(jq -r .nodes.nixpkgs.locked.narHash /src/flake.lock)" '.nodes.demo.locked.narHash=$hash' original >candidate/flake.lock
reject hash "owner review does not match locked input"
pass "different source, revision, bytes and warm hash substitution refused before profile evaluation"
