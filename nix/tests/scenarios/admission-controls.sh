mkdir "$HOME/fixtures"
(cd "$HOME/fixtures"; bun --no-install "$TESTS/fixtures/admission/controls.ts")
owner
sed -i '2i\  office.hex = { enable = true; executable = "/home/dev/bin/hex-fixture"; model = "speech"; opencodeInWsl = false; }; office.claude.enable = true;' office.nix
activate
mkdir "$HOME/bin"
export PATH="$HOME/bin:$PATH"
for cmd in docker claude hex-fixture; do
  cat >"$HOME/bin/$cmd" <<'SCRIPT'
#!/usr/bin/env bash
case "$*" in
  'model list --json') echo '{"status":"models","models":[{"id":"speech","selected":false}]}' ;;
  --version) echo 'version 1.2.3' ;;
  *) echo "$0 $*" >>"$HOME/invoked"; exit 1 ;;
esac
SCRIPT
  sed -i "1c#!$(command -v bash)" "$HOME/bin/$cmd"
  chmod +x "$HOME/bin/$cmd"
done
deny() {
  local reason=$1
  shift
  if "$@" >report 2>&1; then fail "accepted $*"; fi
  grep -F "$reason" report || { cat report; fail "unexpected failure"; }
  test ! -e "$HOME/invoked"
}
deny 'blocked: Hex' office-hex apply
deny 'blocked: Hex' hex model install speech
deny 'blocked: Claude' office-claude update
deny 'blocked: Executor' office apps deploy
pass "blocked runtime installers and deployment before child/API"
export OFFICE_MANIFEST="$PWD/current"
jq --arg source "$PWD/compose.yaml" '.compose={override:null,services:{worker:{source:$source,environment:{},generated:{},secretFiles:{},hook:null,spawnLabel:null}}} | .policy.sources.registries=["example.invalid"]' "$MANIFEST" >current
echo "services: {worker: {image: example.invalid/a@sha256:$(printf '%064d' 1)}}" >compose.yaml
deny "unadmitted" office compose up
echo 'services: {worker: {build: .}}' >compose.yaml
deny "blocked: Compose build" office compose up
pass "image/build refused before engine"
jq '.lockedInputs = (input.nodes | del(.root) | map_values(.locked))' "$MANIFEST" /src/flake.lock >current
office policy check --json >report
jq -e '.ok and ([.paths[] | select(.classes == ["owner-installed"])]|length==2)' report
pass "applied protected paths and owner-installed integrations"
mkdir candidate
echo 'throw "MUST NOT EVALUATE"' >candidate/flake.nix
cp /src/flake.lock candidate
office policy admit candidate --json >report
jq -e '.ok and (.paths|length==3)' report
pass "trusted Git event ages and signed cache without candidate evaluation"
for setting in 'extra-substituters = https://example.invalid' 'trusted-public-keys =' 'require-sigs = false'; do
  deny 'Nix' env NIX_CONFIG="$NIX_CONFIG"$'\n'"$setting" office policy admit candidate --json
  jq -e '.ok == false' report
done
pass "extra cache, missing key and disabled signatures rejected"
jq '.nodes.nixpkgs.locked.owner = "unapproved"' /src/flake.lock >candidate/flake.lock
deny "unapproved Git source" office policy admit candidate --json
cp /src/flake.lock candidate/
jq '{sfw:.}' /src/nix/policy/sfw.json >candidate/pins.json
office policy admit candidate --json >report
jq '.sfw.url="https://example.invalid/app"' candidate/pins.json >bad
mv bad candidate/pins.json
deny "unapproved release URL" office policy admit candidate --json
jq '{sfw:(.hash=("0"*64))}' /src/nix/policy/sfw.json >candidate/pins.json
deny "changed release hash" office policy admit candidate --json
pass "unapproved sources and changed release hash refused"
rm candidate/pins.json
mkdir -p candidate/nix/modules/tools candidate/nix/policy
cp -r /src/nix/modules/tools/opencode-drive candidate/nix/modules/tools/
cp /src/nix/policy/ledger.* candidate/nix/policy/
office policy admit candidate --json >report
cd candidate/nix/policy
url=$(jq -r '.packages["node_modules/@effect/platform-node"].resolved' ../modules/tools/opencode-drive/package-lock.json)
jq --arg url "$url" 'del(.[$url])' ledger.json >bad
mv bad ledger.json
deny "modified admission ledger" office policy admit ../.. --json
sha256sum ledger.json | cut -d" " -f1 >ledger.sha256
deny "missing or mismatched ledger" office policy admit ../.. --json
pass "modified ledger and missing transitive rejected"
