owner
git init -q "$HOME/ticker"
(cd "$HOME/ticker"
 echo "echo acquired" >hook
 GIT_AUTHOR_DATE=2001-01-01T00:00:00Z GIT_COMMITTER_DATE=2001-01-01T00:00:00Z commit fresh)
rev=$(git -C "$HOME/ticker" rev-parse HEAD)
sed -i '1s/lib, /lib, pkgs, /; $d' office.nix
cat >>office.nix <<'NIX'
  office.workspace.references.content = { url = "/home/dev/ticker"; usage = "workspace"; };
  office.browser = { enable = true; deadbolt = true; };
  office.claude.enable = true;
  office.codex = {
    enable = true;
    package = (pkgs.writeShellScriptBin "codex" "exec /home/dev/bin/claude \"$@\"") // { version = "1.0.0"; };
  };
  office.hex = { enable = true; executable = "/home/dev/bin/fixture-hex"; model = "speech"; opencodeInWsl = false; };
}
NIX
commit boundaries
activate
office references update
test "$(git -C "$HOME/office/references/content" rev-parse HEAD)" = "$rev"
pass "workspace-only checkout accepts configured origin without software admission"
mkdir candidate
# A fresh local Git publication with old author and committer dates.
nix flake prefetch --json git+file:///home/dev/ticker >prefetch
jq -n --arg rev "$rev" --arg hash "$(jq -er .hash prefetch)" '{
  root:"root",version:7,nodes:{root:{inputs:{ticker:"ticker"}},ticker:{locked:{
    type:"git",url:"file:///home/dev/ticker",rev:$rev,narHash:$hash,lastModified:978307200}}}}' >candidate/flake.lock
if office policy admit candidate --json >report; then fail "backdated commit"; fi
jq -e '.ok==false and .reasons==["input ticker: younger than 72 hours"]' report
mkdir broken-tree
printf '#!%s\nexit 1\n' "$(command -v bash)" >broken-tree/nix-store
chmod +x broken-tree/nix-store
if PATH="$PWD/broken-tree:$PATH" office policy admit candidate --json >report; then fail "pending tree"; fi
jq -e '.reasons==["input ticker: younger than 72 hours"] and any(.paths[]; .evidence.kind=="first-seen-pending")' report
ledger=$(jq -r .stateDir "$MANIFEST")/admission/first-seen.json
first=$(jq -er --arg rev "$rev" '.["file:///home/dev/ticker/"+$rev]|select(.kind=="first-seen")|.time' "$ledger")
# Controlled future clock for this fixture alone. Never change the observation.
echo 'Date.now = () => Date.parse(process.env.FIRST) + Number(process.env.ELAPSED)' >clock.js
fixture_admit() {
  FIRST="$first" ELAPSED=$1 bun --no-install --preload "$PWD/clock.js" /src/nix/helper/main.ts policy admit candidate --json
}
if fixture_admit $((72*3600000-1)) >report; then fail "early admission"; fi
jq -e '.reasons==["input ticker: younger than 72 hours"]' report
fixture_admit $((72*3600000)) | jq -e '.ok and any(.paths[]; .evidence.kind=="first-seen")'
pass "fixture observations: backdated commit deferred; controlled clock crosses exactly 72 hours"
for usage in executable both; do
  sed -i -E "s/usage = \"[a-z]+\"/usage = \"$usage\"/" office.nix
  activate
  jq -e --arg usage "$usage" '.workspace.references.content.usage==$usage' "$MANIFEST"
  if office references update 2>err; then fail "mutable executable"; fi
  grep -F 'pinned GitHub reference' err
done
pass "same reference consumed as code (alone or both) is an acquisition"
mkdir -p "$HOME/bin" "$HOME/.local/bin"
export PATH="$HOME/bin:$PATH"
for exe in "$HOME/bin/claude" "$HOME/bin/fixture-hex" "$HOME/.local/bin/deadbolt"; do
  cat >"$exe" <<'SCRIPT'
#!/bin/bash
echo "$0 $*" >>"$HOME/children"
case "$*" in
  --version) echo 'version 3.2.1' ;;
  'model list --json') echo '{"status":"models","models":[{"id":"speech","selected":true}]}' ;;
  --plugin-dir*--mcp-config*--version|*"-p install"|*"--model fixture -p update") [[ $DISABLE_AUTOUPDATER == 1 && $CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC == 1 ]];;
  # Check the caller-supplied prompt after wrapper options.
  *"--print update"|*"-- update") exit 0 ;;
  *) exit 1 ;;
esac
SCRIPT
  sed -i "1c#!$(command -v bash)" "$exe"
  chmod +x "$exe"
done
for pair in "office-deadbolt install" "office-claude -- update" "office-claude -- -p update" "office-claude -p -- install" "office-claude -- plugin install x" "hex check-for-updates" "office-claude install" "office-claude plugin install foo" "hex model install speech"; do
  if $pair 2>err; then fail "managed installer"; fi
  grep -F 'blocked:' err
  test ! -e "$HOME/children"
done
for app in office-claude office-codex; do
  for args in "update" "--model x update" "--name x update" "--json-schema s update" "-r abc update" \
    "--debug-file f plugin install x" "--unknown arg upgrade" "--plugin-url https://example.invalid/p.zip" \
    "--plugin-url=x" "--file x" "--file=x" "--teleport=x" "-p text install" "-p --file x" "--print update plugin"; do
    if "$app" $args 2>err; then fail "$app $args"; fi
    grep -F 'blocked:' err
    test ! -e "$HOME/children"
  done
done
for args in "-p update" "--oss" "--local-provider=ollama"; do
  if office-codex $args 2>err; then fail "Codex $args"; fi
  grep -F 'blocked:' err
  test ! -e "$HOME/children"
done
office-claude --print update
office-codex -- update
office-claude --version
office-claude -p install
office-claude --model fixture -p update
office-hex apply
# Policy fixture with only independently witnessed public inputs and reference.
jq '.lockedInputs=(input.nodes|del(.root)|map_values(.locked)) |
 .policy.sources.flakes+=["github:anomalyco/rune"] |
 .workspace.references.content += {url:"https://github.com/anomalyco/rune.git",ref:"5f247285e0524a0dce00b1ab65682428e6e19eb3"}' "$MANIFEST" /src/flake.lock >trusted
bun --no-install "$TESTS/fixtures/admission/state.mjs" "$PWD/trusted" releases
OFFICE_MANIFEST="$PWD/trusted" office policy check --json >report || { jq .reasons report; fail "installed apps"; }
jq -e '([.paths[]|select(.classes==["owner-installed"] and .evidence.version=="3.2.1")|.path]|sort)==["Claude","Hex","deadbolt"] and
 any(.paths[]; .path=="Git references/content" and .classes==["source-approved","locked","age"])' report
grep 'claude --plugin-dir' "$HOME/children"
grep 'fixture-hex model list --json' "$HOME/children"
grep 'deadbolt --version' "$HOME/children"
pass "fixture observations: no installer child; installed Claude launch, Hex model selection, Windows bridge detection and approved dual-use reference"
# A locked module with no evaluable outputs still contributes policy data.
(
  cd "$HOME/ticker"
  echo 'throw "must not evaluate"' >flake.nix
  mkdir -p nix/policy
  jq 'with_entries(select(.key|test("awscli.amazonaws.com|anoma.ly/release/browse"))) |
    .unsupported = (first(.[] | select(.url|startswith("https://awscli."))) | .url |= sub("x86_64";"aarch64"))' /src/nix/policy/releases.json >nix/policy/releases.json
  commit pins
)
rev=$(git -C "$HOME/ticker" rev-parse HEAD)
nix flake prefetch --json git+file:///home/dev/ticker >prefetch
jq --arg rev "$rev" --arg hash "$(jq -er .hash prefetch)" '.nodes.ticker.locked += {rev:$rev,narHash:$hash}' candidate/flake.lock >lock
mv lock candidate/flake.lock
# New state, never the installed-app fixture above.
jq '.stateDir="/home/dev/input-test"' "$MANIFEST" >input-manifest
export OFFICE_MANIFEST="$PWD/input-manifest"
if office policy admit candidate --json >report; then fail "admitted module pins"; fi
jq -e 'any(.paths[]; .path=="input ticker" and .evidence.kind=="first-seen-pending") and
 any(.paths[]; (.path|startswith("input ticker: https://awscli")) and .evidence.kind=="upstream-publication") and
 any(.paths[]; (.path|startswith("input ticker: https://anoma.ly")) and .evidence.kind=="first-seen-pending" and .evidence.eligibleFrom)' report || { cat report; fail "missing module policy"; }
first=$(jq -er '.paths[]|select(.path=="input ticker")|.evidence.time' report)
if fixture_admit $((73*3600000)) >report; then fail "admitted unsupported module pin"; fi
jq -e '(.reasons|length)==1 and (.reasons[0]|startswith("input ticker: unsupported") and contains("unreviewed AWS CLI distribution")) and
 any(.paths[]; (.path|startswith("input ticker: https://awscli")) and .evidence.kind=="upstream-publication" and (.classes|index("age")))' report
pass "fixture observations: reviewed archive matures; unreviewed AWS platform stays blocked"
(
  cd "$HOME/ticker"
  mkdir -p nix/modules/tools
  cp -R /src/nix/modules/tools/opencode-drive nix/modules/tools/
  echo '{"images":{"example.invalid/image@sha256:bad":{"metadata":"https://example.invalid","releaseDate":"2001-01-01T00:00:00Z"}}}' >nix/policy/ledger.json
  sha256sum nix/policy/ledger.json | cut -d' ' -f1 >nix/policy/ledger.sha256
  commit locks
)
rev=$(git -C "$HOME/ticker" rev-parse HEAD)
nix flake prefetch --json git+file:///home/dev/ticker >prefetch
jq --arg rev "$rev" --arg hash "$(jq -er .hash prefetch)" '.nodes.ticker.locked += {rev:$rev,narHash:$hash}' candidate/flake.lock >lock
mv lock candidate/flake.lock
if office policy admit candidate --json >report; then fail "admitted unprotected module"; fi
jq -e 'any(.reasons[]; startswith("input ticker nix/policy: missing or mismatched ledger entry")) and
  any(.reasons[]; startswith("input ticker: example.invalid/image@sha256:bad: modified or untrusted image receipt"))' report
pass "sealed input ledger still needs trusted image receipts and transitive npm coverage"
