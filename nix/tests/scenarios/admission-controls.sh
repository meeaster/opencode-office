mkdir "$HOME/fixtures"
(
  cd "$HOME/fixtures"
  git init -q fixture
  GIT_AUTHOR_DATE=2001-01-01T00:00:00Z GIT_COMMITTER_DATE=2001-01-01T00:00:00Z git -C fixture commit --allow-empty -qm backdated
  export BACKDATED=$(git -C fixture rev-parse HEAD)
  bun --no-install "$TESTS/fixtures/admission/controls.ts"
)
owner
sed -i '$d' office.nix
cat >>office.nix <<'NIX'
  office.shell = { enable = true; firewallExecutable = "/home/dev/bin/claude"; plugins = []; theme = "disabled"; };
  office.hex = { enable = true; executable = "/home/dev/bin/hex-fixture"; model = "speech"; opencodeInWsl = false; };
  office.claude.enable = true;
  office.executor.enable = true;
  # Keep Executor's Compose command, but supply only the test service below.
  office.compose.services = lib.mkForce {};
  office.workspace.references.untrusted.url = "https://github.com/example/untrusted.git";
}
NIX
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
cat >"$HOME/record-network.js" <<'SCRIPT'
import { appendFileSync } from "node:fs"
globalThis.fetch = new Proxy(fetch, { apply() {
  appendFileSync(process.env.HOME + "/invoked", "unexpected metadata or artifact request\n")
  throw Error("unexpected network")
} })
SCRIPT
offline() {
  bun --no-install --no-env-file --preload "$HOME/record-network.js" /src/nix/helper/main.ts "$@"
}
deny() {
  local reason=$1
  shift
  if "$@" >report 2>&1; then fail "accepted $*"; fi
  grep -Fq "$reason" report || { cat report; fail "unexpected failure"; }
  test ! -e "$HOME/invoked"
}
deny 'blocked: Hex' office-hex apply
deny 'blocked: Hex' hex model install speech
deny 'blocked: Claude' office-claude update
deny 'blocked: Executor' office apps deploy
for cmd in pip pip3 uv uvx; do
  deny 'blocked: runtime pip/uv' zsh -fic "source ~/.local/share/office/init.zsh; $cmd install example"
done
pass "blocked runtime installers and deployment before child/API"
jq --arg git "$HOME/bin/claude" '.workspace.git=$git | .workspace.references.untrusted += {usage:"executable",ref:("a"*40)}' "$MANIFEST" >untrusted
deny "unapproved Git source" env OFFICE_MANIFEST="$PWD/untrusted" office references update
pass "executable workspace dependency denied before Git"
export OFFICE_MANIFEST="$PWD/current"
jq --arg source "$PWD/compose.yaml" '.compose={override:null,services:{worker:{source:$source,environment:{},generated:{},secretFiles:{},hook:null,spawnLabel:null}}} | .policy.sources.registries=["example.invalid"]' "$MANIFEST" >current
echo "services: {worker: {image: example.invalid/a@sha256:$(printf '%064d' 1)}}" >compose.yaml
deny "unadmitted" office compose up
echo 'services: {worker: {build: .}}' >compose.yaml
deny "blocked: Compose build" office compose up
pass "image/build refused before engine"
image="example.invalid/a@sha256:$(printf '%064d' 1)"
echo "services: {worker: {image: $image}}" >compose.yaml
jq --arg image "$image" '.imageLedger[$image]={metadata:"https://example.invalid/releases",releaseDate:"2020-01-01T00:00:00Z"}' current >approved
cat >"$HOME/bin/docker" <<'SCRIPT'
#!/usr/bin/env bash
[[ "$*" == *" up -d --no-build "* ]] || exit 1
touch "$HOME/approved-image"
SCRIPT
OFFICE_MANIFEST="$PWD/approved" deny "declared-unverified" office compose up
fixture_images "$PWD/approved"
OFFICE_MANIFEST="$PWD/approved" office compose up
test -e "$HOME/approved-image"
pass "fixture observations: only approved immutable image reaches recorder; builds disabled"
mkdir -p images/nix/policy
cp /src/flake.lock images/
images=images/nix/policy
jq '{images:.imageLedger}' approved >"$images/ledger.json"
sha256sum "$images/ledger.json" | cut -d" " -f1 >"$images/ledger.sha256"
jq '.lockedInputs=(input.nodes|del(.root)|map_values(.locked))' approved /src/flake.lock >image-trust
OFFICE_MANIFEST="$PWD/image-trust" offline policy admit images --json >report
jq -e '.ok and any(.paths[]; .evidence.kind=="first-seen")' report
sed -i 's/2020-01/2019-01/' "$images/ledger.json"
OFFICE_MANIFEST="$PWD/image-trust" deny "modified admission ledger" offline policy admit images --json
sha256sum "$images/ledger.json" | cut -d" " -f1 >"$images/ledger.sha256"
OFFICE_MANIFEST="$PWD/image-trust" deny "modified or untrusted image receipt" offline policy admit images --json
pass "fixture observations: image-only ledger requires both seal and trusted image receipt"
jq '.lockedInputs = (input.nodes | del(.root) | map_values(.locked))' "$MANIFEST" /src/flake.lock >current
deny "Hex model installation required" office policy check --json
sed -i 's/"selected":false/"selected":true/' "$HOME/bin/hex-fixture"
office-hex apply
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
  NIX_CONFIG="$NIX_CONFIG"$'\n'"$setting" deny 'Nix' offline policy admit candidate --json
  jq -e '.ok == false' report
done
pass "extra cache, missing key and disabled signatures rejected"
jq '.nodes.nixpkgs.locked.owner = "unapproved"' /src/flake.lock >candidate/flake.lock
deny "unapproved Git source" offline policy admit candidate --json
jq '.nodes.nixpkgs.locked.narHash = .nodes["home-manager"].locked.narHash' /src/flake.lock >candidate/flake.lock
deny "changed input narHash" offline policy admit candidate --json
jq 'del(.nodes.nixpkgs)' /src/flake.lock >candidate/flake.lock
deny "missing flake input lock" offline policy admit candidate --json
cp /src/flake.lock candidate/
mkdir -p candidate/nix/policy
jq '{sfw:.}' /src/nix/policy/sfw.json >candidate/nix/policy/releases.json
office policy admit candidate --json >report
office policy admit candidate --json --verify-metadata >report || { cat report; fail "metadata"; }
jq -e ".ok and (.paths|length==4)" report
pass "live forge run and release API metadata verification"
jq '.sfw.url="https://example.invalid/app"' candidate/nix/policy/releases.json >bad
mv bad candidate/nix/policy/releases.json
deny "unapproved release URL" offline policy admit candidate --json
jq '{sfw:(.hash=("0"*64))}' /src/nix/policy/sfw.json >candidate/nix/policy/releases.json
deny "changed release hash" offline policy admit candidate --json
pass "unapproved sources and changed release hash refused"
rm candidate/nix/policy/releases.json
mkdir -p candidate/nix/modules/tools candidate/nix/policy
cp -r /src/nix/modules/tools/opencode-drive candidate/nix/modules/tools/
cp /src/nix/policy/ledger.* candidate/nix/policy/
office policy admit candidate --json >report
cd candidate/nix/policy
url=$(jq -r '.packages["node_modules/@effect/platform-node"].resolved' ../modules/tools/opencode-drive/package-lock.json)
jq --arg url "$url" 'del(.[$url])' ledger.json >bad
mv bad ledger.json
deny "modified admission ledger" offline policy admit ../.. --json
sha256sum ledger.json | cut -d" " -f1 >ledger.sha256
deny "missing or mismatched ledger" offline policy admit ../.. --json
pass "modified ledger and missing transitive rejected"
jq --arg url "$url" '.[$url].releaseDate="2001-01-01T00:00:00Z"' /src/nix/policy/ledger.json >ledger.json
sha256sum ledger.json | cut -d" " -f1 >ledger.sha256
deny "modified or untrusted receipt" offline policy admit ../.. --json
bun --no-install -e '
import {parseLedger} from "/src/nix/helper/admission-packages.ts"
const encoded = JSON.stringify(parseLedger(await Bun.file("ledger.json").text())[process.argv[1]])
const m = await Bun.file(process.env.OFFICE_MANIFEST).json()
await Bun.write(m.stateDir+"/admission/receipts/"+new Bun.CryptoHasher("sha256").update(encoded).digest("hex"), "")
' "$url"
deny "modified or untrusted receipt" offline policy admit ../.. --json
pass "rewritten receipt with recomputed checksum is not trusted"
