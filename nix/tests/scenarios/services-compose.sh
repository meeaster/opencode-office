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
  if (path==="/apps" && !post) {
    if (existsSync("installed")) for (const slug of readFileSync("installed","utf8").trim().split(" ")) {
      if (apps.some(a=>a.slug===slug)) continue
      const app={slug,id:slug,activeVersion:"installed",requirements:{accounts:{opencode:{scope:"app",provider:"shared"}}}}
      if (slug==="whoop") {
        app.copiedFrom={name:"@executor.sh/whoop"}
        linked.add(slug)
        sources[slug]=[{path:"index.ts",content:"export const original=true"},{path:"package.json",content:'{"dependencies":{"apps":"1.0.0"}}'}]
      } else if (slug==="assistant") app.requirements.accounts.email={scope:"app",provider:"mail"}
      apps.push(app)
    }
    return json(apps)
  }
  const [, , id, op] = path.split("/")
  if (op==="source") {
    if (id==="whoop") return json({files:sources[id]})
    const files=JSON.parse(readFileSync(id+".json","utf8"))
    const file=name=>files.find(f=>f.path===name)?.content
    if (id==="contributed" && !file("package.ts")?.includes('"port": 1234')) return new Response("",{status:422})
    if (id==="opencode" && !file("office.ts")?.includes('"host.docker.internal:4096"')) return new Response("",{status:422})
    return json({files})
  }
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
if office apps plan >err 2>&1; then fail typecheck; fi
grep 'failed typecheck' err
test ! -s "$HOME/writes"
sed -i '$d' "$dir/index.ts"
refuse_deploy() {
  if office apps deploy 2>err; then fail "permitted server install"; fi
  grep -F 'blocked: Executor' err
  test ! -s "$HOME/writes"
}
refuse_deploy
office apps plan | jq -e '(.changed|sort) == ["assistant","opencode"] and .missing==["whoop"]'
if office apps link; then fail "linked missing apps"; fi
test ! -s "$HOME/writes"
# The fixture owner stores files separately. The server validates generated
# settings and accepts account links but has no deploy or install endpoint.
installed() {
  bun --no-install -e '
    import { upload } from "/src/nix/helper/commands/apps.ts"
    const m = await Bun.file(process.env.OFFICE_MANIFEST).json()
    const [slug,source] = process.argv.slice(1)
    await Bun.write(process.env.HOME+"/"+slug+".json",JSON.stringify(upload(m.executor.apps[slug] ?? {source}, "1.0.0", false, m)))
  ' "$1" "$2"
}
for slug in assistant opencode; do installed "$slug" "$workspace/executor-apps/$slug"; done
echo 'whoop assistant opencode' >"$HOME/installed"
office apps link
test "$(grep -c /opencode/existing "$HOME/writes")" = 2
test -s "$state/data/executor/connections/assistant-email"
: >"$HOME/writes"
office apps link
office apps check
test ! -s "$HOME/writes"
echo 'export const changed = true' >>"$dir/index.ts"
office apps plan | jq -e '.changed==["opencode"] and .missing==[]'
refuse_deploy
installed opencode "$dir"
office apps check
pass "real tsc failure writes nothing; fixture catalog, two apps, link reuse and request; unchanged retry; one change"
: >"$HOME/writes"
mkdir "$HOME/contribution"
echo '{"dependencies":{"apps":"1.0.0"}}' >"$HOME/contribution/package.json"
echo 'export const settings = {port: "default"}' >"$HOME/contribution/package.ts"
echo 'import {settings} from "./package.js"; export const port:number = settings.port' >"$HOME/contribution/index.ts"
jq '.executor.apps.contributed = {source:"/home/dev/contribution", owner:"fixture", settings:{port:1234}}' "$HOME/next" >"$HOME/contributed"
OFFICE_MANIFEST=$HOME/contributed office apps plan | jq -e '.changed==["contributed"]'
OFFICE_MANIFEST=$HOME/contributed refuse_deploy
OFFICE_MANIFEST=$HOME/contributed installed contributed "$HOME/contribution"
echo 'whoop assistant opencode contributed' >"$HOME/installed"
OFFICE_MANIFEST=$HOME/contributed office apps link
OFFICE_MANIFEST=$HOME/contributed office apps check
jq -e '.[0] == {slug:"contributed",owner:"fixture"}' "$workspace/.office/executor/contributed.json"
if grep -E "/(deploy|install)" "$HOME/writes"; then fail "unexpected app write"; fi
pass "contributed app sees generated settings during preflight and installed source comparison"
: >"$HOME/writes"
office apps adopt whoop
test -s "$workspace/executor-apps/whoop/.office-catalog"
office apps check
refuse_deploy
test ! -s "$HOME/writes"
rm "$workspace/executor-apps/whoop/.office-catalog"
if office apps check; then fail collision; fi
test ! -s "$HOME/writes"
pass "catalog adoption preserves upload bytes; accidental local replacement refused"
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
