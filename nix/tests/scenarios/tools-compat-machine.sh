source /src/nix/modules/tools/admit.bash
owner
sed -i '1s/{ lib, ... }/{ lib, inputs, ... }/' office.nix
case "$1" in
  tools-compat-machine)
    sed -i '2i\  office.catalog = builtins.filter (name: !(builtins.elem name [ "opencode-drive" ])) (builtins.attrNames (import (inputs.office + "/nix/modules/tools/baselines.nix")));' office.nix
    expected=34 ;;
  tools-compat-full)
    sed -i '2i\  office.catalog = builtins.attrNames (import (inputs.office + "/nix/modules/tools/baselines.nix"));' office.nix
    expected=35 ;;
  *) fail "unknown compatibility suite" ;;
esac
activate
no_removed_tools
cd "$HOME"
mkdir cases
cd cases
suite=/src/nix/modules/tools
python3 "$suite/offline.py" bash "$suite/machine.bash" "$expected"
source "$TESTS/scenarios/tools-compat-map.sh"
jq -e --rawfile cases "$HOME/verified" --argjson expected "$expected" --slurpfile m "$MANIFEST" '
  ($cases | split("\n") | map(select(length > 0)) | unique) as $passed |
  if ($passed | length) != $expected then error("missing compatibility results") else . end |
  reduce $passed[] as $id (.;
    if (.tools[$id].variants | to_entries | all(.[];
      . as {key:$key,value:$v} | $m[0].tools[$key] as $actual |
      $actual.version == $v.shipped and $actual.hold == null and
      $actual.provenance.source == $v.source and ($actual.bins | keys) == ($v.executables | sort)))
    then .tools[$id].verdict = "fixture-pass" else error($id) end)
' /out/tool-map.json >"/out/compat-$expected.json"
pass "$expected offline fixtures match the evaluated generation without holds"
