owner
sed -i '$d' office.nix
cat >>office.nix <<'EOF'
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
commit services
activate
state=$(jq -r .stateDir "$MANIFEST")
workspace=$(jq -r .dir "$MANIFEST")
mkdir -p "$HOME/fake"
export PATH="$HOME/fake:$PATH"
cat >"$HOME/fake/docker" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
echo "$*" >>"$HOME/docker.log"
case "$1 $2" in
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
import {appendFileSync, writeFileSync} from "node:fs"
const apps = []
const sources = {}
const linked = new Set()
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
  if (path==="/framework/release") return json({version:"1.0.0"})
  if (path==="/catalog") return json([{id:"whoop",package:"@executor.sh/whoop"}])
  if (path==="/apps" && !post) return json(apps)
  if (path==="/apps/install" || path==="/apps" && post) {
    const slug=body.name
    const app={slug,id:slug,requirements:{accounts:{opencode:{scope:"app",provider:"shared"}}}}
    if (body.entry) {
      app.copiedFrom={name:"@executor.sh/"+slug}
      linked.add(slug)
      app.activeVersion="from-catalog"
      sources[slug]=[{path:"index.ts",content:"export const original=true"},{path:"package.json",content:'{"dependencies":{"apps":"1.0.0"}}'}]
    }
    apps.push(app)
    return json(app)
  }
  const [, , id, op] = path.split("/")
  const app = apps.find(a=>a.id===id)
  if (op==="deploy") {
    const file=name=>body.files.find(f=>f.path===name)?.content
    if (id==="contributed" && !file("package.ts")?.includes('"port": 1234')) return new Response("",{status:422})
    if (id==="opencode" && !file("office.ts")?.includes('"host.docker.internal:4096"')) return new Response("",{status:422})
    sources[id]=body.files
    app.activeVersion=crypto.randomUUID()
    if (id==="assistant") app.requirements.accounts.email={scope:"app",provider:"mail"}
    return json({app})
  }
  if (op==="source") return json({files:sources[id]})
  if (op==="accounts") {
    if (req.method==="PUT" && path.endsWith("/opencode/existing")) {linked.add(id);return json({})}
    if (post && path.endsWith("email/connections")) {linked.add("mail");return json({url:"https://example.invalid/connect"})}
    if (!post) return json([
      ...(linked.has(id)?[{requirement:"opencode",account:{id:"existing",provider:"shared"}}]:[]),
      ...(linked.has("mail")?[{requirement:"email",account:{id:"new",provider:"mail"}}]:[])
    ])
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
if office compose up; then fail missing; fi
test ! -e "$HOME/docker.log"
cat /proc/sys/kernel/random/uuid >"$HOME/needle"
truncate -s -1 "$HOME/needle"
office secrets set worker.PASSWORD <"$HOME/needle"
cat >"$HOME/bad.yaml" <<'EOF'
services:
  other:
    image: example.invalid/other:v1
    environment:
      TOKEN: ${PASSWORD_FILE}
EOF
jq '.compose.services.other = (.compose.services.worker | .secretFiles = {} | .source = "/home/dev/bad.yaml")' "$MANIFEST" >"$HOME/bad"
if OFFICE_MANIFEST=$HOME/bad office compose up; then fail scope; fi
test ! -e "$HOME/docker.log"
pass "one service group cannot interpolate another group's private variable"
office up
office compose check
office status | jq -e '.providers.compose | contains("running: executor,worker")'
if office check >"$HOME/check" 2> "$HOME/diagnostic"; then fail "executor setup not checked"; fi
grep "run office apps setup first" "$HOME/diagnostic"
old=$(<"$HOME/current")
test "$(cat "$state/data/executor/highest-version")" = 2.0.0-beta.90
test ! -e "$HOME/writes"
pass "missing prevents start; 0600 file passed to fake Docker; real loopback health before high-water"
record=$state/compose/applied.json
cp "$record" "$HOME/old"
jq '.compose.services.executor.source = "/home/dev/upgrade.yaml" | .opencode.url = "http://127.0.0.1:4096"' "$MANIFEST" >"$HOME/next"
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
pass "held; failed inspect preserves receipt; stop, archive both volumes, apply; downgrade refused"
printf rotated >"$HOME/needle"
office secrets set worker.PASSWORD <"$HOME/needle"
office compose up
test ! -e "$old"
test "$(<"$HOME/current")" != "$old"
pass "rotation changes file path and prunes old delivery"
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
mkdir -p "$workspace/node_modules/apps"
echo '{"version":"1.0.0","types":"index.d.ts"}' >"$workspace/node_modules/apps/package.json"
echo 'export type App = string' >"$workspace/node_modules/apps/index.d.ts"
for slug in assistant opencode; do
  dir=$workspace/executor-apps/$slug
  mkdir -p "$dir"
  echo '{"dependencies":{"apps":"0.9.0"}}' >"$dir/package.json"
  echo 'import type {App} from "apps"; export const ok: App = "yes"' >"$dir/index.ts"
  echo 'export const host = "placeholder"' >"$dir/office.ts"
done
: >"$HOME/writes"
echo 'const broken: string = 1' >>"$dir/index.ts"
if office apps deploy; then fail typecheck; fi
test ! -s "$HOME/writes"
sed -i '$d' "$dir/index.ts"
office apps deploy
test "$(grep -c /deploy "$HOME/writes")" = 2
test "$(grep -c /install "$HOME/writes")" = 1
test "$(grep -c /opencode/existing "$HOME/writes")" = 2
test -s "$state/data/executor/connections/assistant-email"
: >"$HOME/writes"
office apps deploy
office apps check
test ! -s "$HOME/writes"
echo 'export const changed = true' >>"$dir/index.ts"
office apps deploy
test "$(cat "$HOME/writes")" = /apps/opencode/deploy
pass "real tsc failure writes nothing; fixture catalog, two apps, link reuse and request; unchanged retry; one change"
: >"$HOME/writes"
mkdir "$HOME/contribution"
echo '{"dependencies":{"apps":"1.0.0"}}' >"$HOME/contribution/package.json"
echo 'export const settings = {port: "default"}' >"$HOME/contribution/package.ts"
echo 'import {settings} from "./package.js"; export const port:number = settings.port' >"$HOME/contribution/index.ts"
jq '.executor.apps.contributed = {source:"/home/dev/contribution", owner:"fixture", settings:{port:1234}}' "$HOME/next" >"$HOME/contributed"
OFFICE_MANIFEST=$HOME/contributed office apps deploy
OFFICE_MANIFEST=$HOME/contributed office apps check
jq -e '.[0] == {slug:"contributed",owner:"fixture"}' "$workspace/.office/executor/contributed.json"
test "$(grep -c /deploy "$HOME/writes")" = 1
pass "contributed app sees generated settings during both preflight and upload"
: >"$HOME/writes"
office apps adopt whoop
test -s "$workspace/executor-apps/whoop/.office-catalog"
office apps deploy
test ! -s "$HOME/writes"
rm "$workspace/executor-apps/whoop/.office-catalog"
if office apps deploy; then fail collision; fi
test ! -s "$HOME/writes"
pass "catalog adoption preserves upload bytes; accidental local replacement refused"
jq 'del(.compose.services.worker)' "$HOME/next" >"$HOME/withdrawn"
OFFICE_MANIFEST=$HOME/withdrawn office compose up
test ! -e "$(<"$HOME/current")"
jq -e '.services | keys == ["executor"]' "$record"
office compose up
test -e "$(<"$HOME/current")"
pass "withdrawn service drops immediately and prunes plaintext; re-enable restores delivery"
rm "$HOME/upgrade.yaml" worker.yaml
mv "$workspace" "$HOME/offline"
office down
office release
test ! -e "$HOME/.local/state/office/machine.json"
test ! -e "$(<"$HOME/current")"
grep ' down --remove-orphans$' "$HOME/docker.log"
if grep -E ' down .* (-v|--volumes)|volume rm' "$HOME/docker.log"; then fail retention; fi
pass "down without source or workspace; private delivery removed; no volume deletion"
