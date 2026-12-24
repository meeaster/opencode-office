# A fresh Git repo and TLS endpoints, no live forge. Keep simulated authority
# responses and the Nix fetcher's URL cache private to this container.
echo "127.0.0.1 api.github.com github.com codeload.github.com static.rust-lang.org" >>/etc/hosts
ssl=$(nix build --no-link --print-out-paths --impure --expr '(builtins.getFlake "git+file:///src").inputs.nixpkgs.legacyPackages.x86_64-linux.openssl.bin')
"$ssl/bin/openssl" req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=api.github.com \
  -addext subjectAltName=DNS:api.github.com,DNS:github.com,DNS:codeload.github.com,DNS:static.rust-lang.org -keyout key -out cert 2>/dev/null
export NODE_EXTRA_CA_CERTS="$HOME/cert"
cat /etc/ssl/certs/ca-certificates.crt cert >ca
export NIX_SSL_CERT_FILE="$HOME/ca"
git init -q upstream
(
  cd upstream
  echo '{ outputs = _: { version = "one"; }; }' >flake.nix
  commit one
)
base=$(git -C upstream rev-parse HEAD)
bun --no-install "$TESTS/fixtures/update-forge.mjs" &
server=$!
trap 'kill "$server" 2>/dev/null || :' EXIT
timeout 10 bash -c 'until test -f "$HOME/listening"; do sleep .05; done'
# Claude's controller admission also queries the simulated GitHub API.
(source "$TESTS/fixtures/n3/claude.sh" claude)
export NIX_CACHE_HOME="$HOME/forge-cache"
mkdir config
cd config
cp -R /src/{flake.nix,flake.lock,nix,packages} .
cp nix/template/office.nix .
cp "$HOME/tools.lock.json" .
# This forge exercises the legacy graph gate (including declared module pins).
# Fixture adapter only: production profile admission needs reviewed tree bindings.
cat >"$HOME/graph-admit" <<'SH'
#!/bin/sh
set -eu
dir=${1%#personal}
test "$dir" != "$1"
shift
case ${2:-} in --before-prefetch=*) exec office policy admit "$dir" "$@" ;; esac
if ! office policy admit "$dir" "$@" >"$HOME/verdict"; then cat "$HOME/verdict"; exit 1; fi
out=$(nix eval --offline --no-update-lock-file --raw "path:$dir#homeConfigurations.personal.activationPackage.outPath")
jq --arg out "$out" '.paths=[{path:"profile personal",evidence:{outPath:$out}}]' "$HOME/verdict"
SH
chmod +x "$HOME/graph-admit"
sed -i '/^  office.name/a\  office.policy.sources.flakes = [ "github:example/ticker" "file:///home/dev/dep" ];\n  office.update = { directory = "/home/dev/config"; mode = "automatic"; admitCommand = [ "/home/dev/graph-admit" ]; inputs.ticker = "example/ticker"; };' office.nix
sed -i '/^  inputs = {/a\    ticker.url = "github:example/ticker";
s/outputs = { self,/outputs = inputs@{ ticker, self,/
 /^      overlays.default/i\      homeConfigurations.personal = self.lib.mkOffice { inherit inputs; modules = [ ./office.nix { home.file."ticker".text = ticker.version; office.toolsLock = ./tools.lock.json; office.tools = if ticker.version == "two" then { claude.source = "upstream"; } else {}; office.claude = { enable = true; provision = ticker.version == "two"; acceptLicense = true; }; } ]; };' flake.nix
# A clock only in this disposable helper; log gate order across child processes.
cat >"$HOME/time.mjs" <<'JS'
import {appendFileSync,readFileSync} from "node:fs"
const now = Number(readFileSync("/home/dev/now","utf8"))
Date.now = () => now
if (process.argv[2] === "policy") {
  const lock = JSON.parse(readFileSync(process.argv[4]+"/flake.lock","utf8"))
  appendFileSync("/home/dev/events", (process.argv[6] ?? "full")+" "+lock.nodes.ticker.locked.rev+"\n")
}
JS
sed -i 's|--config=/dev/null|--config=/dev/null --preload /home/dev/time.mjs --preload /src/nix/tests/fixtures/admission/observer.mjs|' nix/pkgs/office.nix
now=$(date +%s%3N)
advance() { now=$((now+$1)); echo "$now" >"$HOME/now"; }
advance 0
git init -q
git add .
# Generate the initial lock with a local Git tree, then represent the exact
# same archive under the fixture forge's floating GitHub identity.
nix flake lock --override-input ticker "git+file://$HOME/upstream"
jq '.nodes.ticker |= (.original={type:"github",owner:"example",repo:"ticker"} | .locked=(.original + (.locked|{narHash,lastModified,rev})))' flake.lock >tmp
mv tmp flake.lock
commit baseline
activate
state=$(jq -r .stateDir "$MANIFEST")
bun --no-install "$TESTS/fixtures/admission/state.mjs" "$MANIFEST" releases
last=$state/updates/last.json
day3=$((72*3600000))
unchanged() {
  git diff --exit-code HEAD -- flake.lock
  test "$(jq -r .nodes.ticker.locked.rev flake.lock)" = "$base"
  test "$(cat "$HOME/ticker")" = one
  jq -e '.tools.claude==null and .claude.executable=="claude"' "$MANIFEST"
}
observe() {
  office update --timer
  jq -e '.status=="deferred" and .phase=="discovery"' "$last"
  unchanged
  advance "$day3"
}
(
  cd "$HOME/upstream"
  mkdir -p nix/policy
  echo 'throw "blocked input evaluated"' >flake.nix
  jq -n '{blocked:{version:"1",url:"https://awscli.amazonaws.com/unsupported.zip",hash:("1"*64),releaseDate:"2001-01-01T00:00:00Z"}}' >nix/policy/releases.json
  commit blocked
)
bad=$(git -C "$HOME/upstream" rev-parse HEAD)
observe
if office update --timer; then fail "activated unreviewed input"; fi
jq -e '.phase=="admission" and .status=="blocked" and (.outcomes["input ticker"]|contains("needs review"))' "$last"
unchanged
if grep -Fx "full $bad" "$HOME/events"; then fail "passed unreviewed input to full admission"; fi
if office update; then fail "admitted blocked input"; fi
jq -e '.phase=="admission" and .status=="blocked" and (.outcomes["input ticker"]|contains("input ticker: blocked") and contains("declared-unverified"))' "$last"
unchanged
grep -Fx -- "--before-prefetch=ticker $bad" "$HOME/events"
grep -Fx "archive $bad" "$HOME/events"
grep -Fx "full $bad" "$HOME/events"
pass "fixture observations: blocked module refused after prefetch; original lock and active version intact"
git init -q "$HOME/dep"
(cd "$HOME/dep"; echo '{ outputs = _: { version = "two"; }; }' >flake.nix; commit dependency)
(
  cd "$HOME/upstream"
  echo '{ inputs.dep.url = "git+file:///home/dev/dep"; outputs = { self, dep }: { inherit (dep) version; }; }' >flake.nix
  jq '.blocked.url="https://static.rust-lang.org/dist/fixture" | {pending:.blocked}' nix/policy/releases.json >tmp
  mv tmp nix/policy/releases.json
  # The input declares a real screened npm package. Its revision must age
  # independently of that older registry publication.
  jq 'with_entries(select(.key|contains("claude-code")))' /src/nix/policy/packages.json >nix/policy/packages.json
  jq 'with_entries(select(.key|contains("claude-code")))' /src/nix/policy/ledger.json >nix/policy/ledger.json
  nix flake lock
  commit changed
)
good=$(git -C "$HOME/upstream" rev-parse HEAD)
# The prior blocked tip is still in history until the new one ages.
if office update --timer; then fail "accepted previous blocked tip"; fi
unchanged
advance "$day3"
if office update --timer; then fail "activated changed transitive graph without review"; fi
hash=$(jq -er '.outcomes["input ticker"]|capture("sha256 (?<hash>[a-f0-9]{64})").hash' "$last")
unchanged
# Fixture approval of this exact generated graph; the real profile gate also
# needs reviewed revision/contents evidence for each new locked input.
sed -i "/^  office.name/a\\  office.update.reviewedLocks = [ \"$hash\" ];" office.nix
commit approved
activate
office update --timer
jq -e '.status=="deferred" and .phase=="admission" and (.outcomes["input ticker"]|startswith("deferred: eligible from ") and contains("input ticker: pending") and contains("input dep: younger"))' "$last"
jq -e 'any(keys[]; startswith("file:///home/dev/dep/")) and any(keys[]; startswith("https://static.rust-lang.org/dist/fixture#"))' "$state/admission/first-seen.json"
unchanged
advance "$((day3-1))"
office update --timer
jq -e '.status=="deferred"' "$last"
unchanged
advance 1
office update --timer
jq -e '.status=="updated" and .outcomes["input ticker"]=="updated"' "$last"
jq -e --arg rev "$good" --arg dep "$(git -C "$HOME/dep" rev-parse HEAD)" '.nodes.ticker.locked.rev==$rev and .nodes[.nodes.ticker.inputs.dep].locked.rev==$dep' flake.lock
test "$(cat "$HOME/ticker")" = two
expected=$(nix eval --raw --no-update-lock-file .#homeConfigurations.personal.config.office.tools.claude.package.version)
jq -e --arg expected "$expected" '.tools.claude.version==$expected and .claude.executable==.tools.claude.bins.claude' "$MANIFEST"
test -x "$(jq -er .claude.executable "$MANIFEST")"
pass "fixture observations: aged input stages verified Claude; a younger input leaves it absent"
test "$(git diff-tree --no-commit-id --name-only -r HEAD)" = flake.lock
git diff --exit-code HEAD -- flake.lock
grep -E -- "^(--before-prefetch=ticker|archive|full) $good" "$HOME/events" | awk '!seen[$0]++' >actual
printf '%s\n' "--before-prefetch=ticker $good" "archive $good" "full $good" | diff -u - actual
pass "fixture observations: automatic input prefetch, transitive and release wait, frozen build, activation and lock commit"
