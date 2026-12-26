owner
sed -i '$d' office.nix
cat >>office.nix <<'EOF'
  office.policy.sources.registries = [ "ghcr.io" "example.invalid" ];
  office.name = "fixture-b5";
  office.executor = { enable = true; catalogApps = [ "whoop" ]; };
  office.secretStore.entries."worker.PASSWORD" = {};
  office.compose.services.worker = {
    source = ./worker.yaml;
    secretFiles.PASSWORD_FILE = "worker.PASSWORD";
  };
EOF
sed -i '/lib.mkDefault "personal"/d' office.nix
echo '}' >>office.nix
cat >worker.yaml <<'EOF'
services:
  worker:
    image: example.invalid/worker:v1
    volumes:
      - ${PASSWORD_FILE}:/run/private:ro
      - state:/data
volumes:
  state:
EOF
mkdir -p nix/policy
worker="example.invalid/worker:v1@sha256:$(printf '%064d' 1)"
sed -i "s|example.invalid/worker:v1|$worker|" worker.yaml
jq --arg worker "$worker" '
  (.registry+"/"+.repository+":"+.version+"@"+.digest) as $image |
  {images:{($image):{metadata,releaseDate}, ($image|sub("beta.90";"beta.91")):{metadata:"https://example.invalid/upgrade",releaseDate:"2020-01-01T00:00:00Z"},
    ($worker):{metadata:"https://example.invalid/worker",releaseDate:"2020-01-01T00:00:00Z"}}}' "$TESTS/fixtures/engine-image.json" >nix/policy/ledger.json
commit services
activate
fixture_images "$MANIFEST"
state=$(jq -r .stateDir "$MANIFEST")
workspace=$(jq -r .dir "$MANIFEST")
mkdir -p "$HOME/fake"
export PATH="$HOME/fake:$PATH"
cat >"$HOME/fake/docker" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
echo "$*" >>"$HOME/docker.log"
case "$1 $2" in
  "image inspect") test ! -e "$HOME/missing-image" ;;
  "volume inspect") test ! -e "$HOME/fail" ;;
  "create --pull=never") echo temporary ;;
  "cp -a") tar -cf - --files-from /dev/null ;;
  "compose "*)
    if [[ "$*" == *" up -d "* && -n ${PASSWORD_FILE:-} ]]; then
      test "$(stat -c %a "$PASSWORD_FILE")" = 600
      echo "$PASSWORD_FILE" >"$HOME/current"
      cmp "$PASSWORD_FILE" "$HOME/needle"
    fi
    if [[ "$*" == *" ps "* ]]; then printf 'executor\nworker\n'; fi
    ;;
esac
EOF
chmod +x "$HOME/fake/docker"
cat >"$HOME/fixture.ts" <<'EOF'
import {appendFileSync, writeFileSync, existsSync, readFileSync} from "node:fs"
let owner, token
const json = Response.json
Bun.serve({ hostname: "127.0.0.1", port: 41440, async fetch(req) {
  const u = new URL(req.url)
  const path = u.pathname.replace(/^\/api\/organizations\/org/,"")
  const post = req.method !== "GET"
  const body = await req.json().catch(()=>({}))
  if (post) appendFileSync("writes",path+"\n")
  if (path==="/health") return new Response("ok")
  if (path==="/api/auth/self-host/config") return json({setup:!owner})
  if (path==="/api/auth/self-host/setup" || path==="/api/auth/sign-in/email") {
    if (owner && (path.endsWith("setup") || owner.password!==body.password)) return new Response("",{status:403})
    owner = body
    return json({}, {headers:{"set-cookie":"auth=ok; HttpOnly"}})
  }
  if (req.headers.get("cookie")==="auth=ok") {
    if (path.endsWith("organization/list")) return json([{name:"fixture-b5",id:"org"}])
    if (path.endsWith("api-key/create")) { token = crypto.randomUUID(); return json({key:token}) }
  }
  if (!token || req.headers.get("authorization")!==`Bearer ${token}`) return new Response("",{status:401})
  if (path==="/api/context") return json({organization:"org"})
  if (path==="/catalog") return json([{id:"whoop",package:"@executor.sh/whoop"}])
  if (path==="/apps" && !post) {
    const slugs = existsSync("installed") ? readFileSync("installed","utf8").trim().split(/\s+/).filter(Boolean) : []
    return json(slugs.map(slug => ({
      slug,
      id: slug,
      ...(slug==="whoop" ? { copiedFrom: { name: existsSync("mismatch") ? "@executor.sh/other" : "@executor.sh/whoop" } } : {}),
    })))
  }
  return new Response("",{status:404})
}})
writeFileSync("ready","")
EOF
(cd "$HOME"; exec bun fixture.ts) >"$HOME/server.log" 2>&1 &
pid=$!
trap 'kill "$pid" 2>/dev/null || true' EXIT
for i in {1..50}; do if test -e "$HOME/ready"; then break; fi; sleep .1; done
test -e "$HOME/ready"
office secrets init >/dev/null
for image in example.invalid/worker:v1 "example.invalid/worker:v1@sha256:$(printf '%064d' 2)"; do
  sed "s|$worker|$image|" worker.yaml >"$HOME/untrusted.yaml"
  jq '.compose.services.worker.source="/home/dev/untrusted.yaml"' "$MANIFEST" >"$HOME/untrusted"
  if OFFICE_MANIFEST=$HOME/untrusted office compose up 2>err; then fail image; fi
  grep -E 'immutable image digest|unadmitted Compose registry' err
  test ! -e "$HOME/docker.log"
done
pass "mutable and unadmitted images refused before any engine call"
if office compose up; then fail missing; fi
test ! -e "$HOME/docker.log"
cat /proc/sys/kernel/random/uuid >"$HOME/needle"
truncate -s -1 "$HOME/needle"
office secrets set worker.PASSWORD <"$HOME/needle"
cat >"$HOME/bad.yaml" <<'EOF'
services:
  other:
    image: example.invalid/worker:v1@sha256:0000000000000000000000000000000000000000000000000000000000000001
    environment:
      TOKEN: ${PASSWORD_FILE}
EOF
jq '.compose.services.other = (.compose.services.worker | .secretFiles = {} | .source = "/home/dev/bad.yaml")' "$MANIFEST" >"$HOME/bad"
if OFFICE_MANIFEST=$HOME/bad office compose up; then fail scope; fi
test ! -e "$HOME/docker.log"
pass "one service group cannot interpolate another group's private variable"
local_image="worker@${worker##*@}"
sed "s|$worker|$local_image|" worker.yaml >"$HOME/local.yaml"
jq '.compose.services.worker.source = "/home/dev/local.yaml"' "$MANIFEST" >"$HOME/local"
if OFFICE_MANIFEST=$HOME/local office compose up; then fail "pullable local image"; fi
test ! -e "$HOME/docker.log"
sed -i '/image:/a\    pull_policy: never' "$HOME/local.yaml"
touch "$HOME/missing-image"
if OFFICE_MANIFEST=$HOME/local office compose up; then fail "missing local image"; fi
grep -F "image inspect --format {{.Id}} $local_image" "$HOME/docker.log"
if grep -q '^compose ' "$HOME/docker.log"; then fail "started without local image"; fi
rm "$HOME/missing-image"
OFFICE_MANIFEST=$HOME/local office compose up
grep -F ' up -d --no-build ' "$HOME/docker.log"
OFFICE_MANIFEST=$HOME/local office compose withdraw
pass "local digest needs never-pull and a successful inspection before startup"
office up
office compose check
office status | jq -e '.providers.compose | contains("running: executor,worker")'
if office check >"$HOME/check" 2> "$HOME/diagnostic"; then fail "executor setup not checked"; fi
grep "run office apps setup first" "$HOME/diagnostic"
old=$(<"$HOME/current")
test "$(cat "$state/data/executor/highest-version")" = 2.0.0-beta.90
test ! -e "$HOME/writes"
pass "fixture observations: missing prevents start; 0600 file passed to fake Docker; real loopback health before high-water"
record=$state/compose/applied.json
cp "$record" "$HOME/old"
jq '.compose.services.executor.source = "/home/dev/upgrade.yaml"' "$MANIFEST" >"$HOME/next"
sed 's/beta.90/beta.91/' "$(jq -r .compose.services.executor.source "$MANIFEST")" >"$HOME/upgrade.yaml"
export OFFICE_MANIFEST=$HOME/next
office compose up
cmp "$record" "$HOME/old"
touch "$HOME/fail"
if office compose up --upgrade; then fail inspect; fi
cmp "$record" "$HOME/old"
rm "$HOME/fail"
: >"$HOME/docker.log"
office up --upgrade
awk '/ stop executor$/{s=NR} /^volume inspect .*executor-/{if (!s || up) exit 1; n++} /^cp -a/{cp++} / up -d /{if(n!=2||cp!=2)exit 1;up=1} END{exit !(s&&up&&n==2&&cp==2)}' "$HOME/docker.log"
test "$(find "$state/compose/backups" -name '*.tar' | wc -l)" = 2
if OFFICE_MANIFEST=$MANIFEST office compose up --upgrade; then fail downgrade; fi
pass "fixture observations: held; failed inspect preserves receipt; stop, archive both volumes, apply; downgrade refused"
printf rotated >"$HOME/needle"
office secrets set worker.PASSWORD <"$HOME/needle"
office compose up
test ! -e "$old"
test "$(<"$HOME/current")" != "$old"
pass "fixture observations: rotation changes file path and prunes old delivery"
EXECUTOR_OWNER_EMAIL=owner@example.invalid office apps setup
envfile=$state/data/executor/office-executor.env
test "$(stat -c %a "$envfile")" = 600
mv "$envfile" "$HOME/first"
mv "$workspace/secrets/executor-owner.enc.json" "$HOME/login"
if office apps setup; then fail reset; fi
mv "$HOME/login" "$workspace/secrets/executor-owner.enc.json"
office apps setup
if cmp -s "$envfile" "$HOME/first"; then fail key; fi
office apps setup
test "$(grep -c 'api-key/create' "$HOME/writes")" = 2
pass "fresh encrypted login; lost login refused; clone recovers and reuses machine key"
: >"$HOME/writes"
if office apps deploy 2>err; then fail "permitted server install"; fi
grep -F 'blocked: Executor' err
test ! -s "$HOME/writes"
if office apps check >err 2>&1; then fail "missing catalog app"; fi
grep 'pending apps: whoop' err
test ! -s "$HOME/writes"
echo whoop >"$HOME/installed"
office apps check
test ! -s "$HOME/writes"
touch "$HOME/mismatch"
if office apps check >err 2>&1; then fail "catalog mismatch"; fi
grep 'catalog mismatch for whoop' err
test ! -s "$HOME/writes"
rm "$HOME/mismatch"
office apps check
if office apps credentials --help >out 2>err; then fail "accepted invalid credentials flag"; fi
test ! -s out
grep -F 'usage: office apps' err
office apps rekey
office apps credentials | jq -e '.email == "owner@example.invalid" and (.password | length > 0)'
test "$(office apps credentials --password-only)" = "$(office apps credentials | jq -r .password)"
test ! -s "$HOME/writes"
pass "fixture catalog check, stored credentials and refused deploy"
jq 'del(.compose.services.worker)' "$HOME/next" >"$HOME/withdrawn"
OFFICE_MANIFEST=$HOME/withdrawn office compose up
test ! -e "$(<"$HOME/current")"
jq -e '.services | keys == ["executor"]' "$record"
office compose up
test -e "$(<"$HOME/current")"
pass "fixture observations: withdrawn service drops immediately and prunes plaintext; re-enable restores delivery"
rm "$HOME/upgrade.yaml" worker.yaml
mv "$workspace" "$HOME/offline"
office down
office release
test ! -e "$HOME/.local/state/office/machine.json"
test ! -e "$(<"$HOME/current")"
grep ' down --remove-orphans$' "$HOME/docker.log"
if grep -E ' down .* (-v|--volumes)|volume rm' "$HOME/docker.log"; then fail retention; fi
pass "down without source or workspace; private delivery removed; no volume deletion"
