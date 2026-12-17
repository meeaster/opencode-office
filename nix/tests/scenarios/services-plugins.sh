# Replace only the remote GitHub URL in the disposable collection, before locking.
(cd /src
 sed -i '/chmod -R u+w plugin/a\    if test -f plugin/index.ts; then chmod u+w plugin/index.ts; sed -i "s|https://api.githubcopilot.com/mcp/|http://127.0.0.1:41440/github|g" plugin/index.ts; fi' nix/modules/secrets/plugin.nix
 commit endpoint)
owner
sed -i '$d' office.nix
cat >>office.nix <<'NIX'
  office.github = { enable = true; readonly = true; act = false; };
  office.executor.enable = true;
  office.opencode = {
    enable = true;
    server = {
      enable = true;
      passwordSecret = "server";
      environment.OPENCODE_DISABLE_MODELS_FETCH = "1";
    };
  };
  office.secrets.server.path = "/home/dev/password";
}
NIX
commit plugins
gen=$(build)
activate
umask 077
cat /proc/sys/kernel/random/uuid >"$HOME/password"
office secrets init >/dev/null
mkdir -p "$HOME/office/.office/executor"
cat >"$HOME/mcp.ts" <<'TS'
import {readFileSync,writeFileSync} from "node:fs"
Bun.serve({hostname:"127.0.0.1",port:41440,async fetch(req){
  if(req.method!=="POST")return new Response("",{status:405})
  const github=new URL(req.url).pathname==="/github"
  const key=github?"github":"executor"
  if(req.headers.get("authorization")!=="Bearer "+readFileSync(key,"utf8").trim() ||
     github && req.headers.get("x-mcp-readonly")!=="true")return new Response("",{status:401})
  const body=await req.json()
  if(body.id===undefined)return new Response(null,{status:202})
  if(body.method==="tools/list")writeFileSync(key+".seen","ok")
  const result=body.method==="initialize"?{protocolVersion:body.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:key,version:"1"}}:{tools:[]}
  return Response.json({jsonrpc:"2.0",id:body.id,result})
}})
TS
(cd "$HOME"; exec bun mcp.ts) >"$HOME/mcp.log" 2>&1 &
mcp=$!
unit=$(jq -r '.services.opencode.unit' "$MANIFEST")
start=$(sed -n 's/^ExecStart=//p' "$unit")
setsid "$start" >"$HOME/server.log" 2>&1 </dev/null &
pid=$!
trap 'kill -- -"$pid" "$mcp" 2>/dev/null || true' EXIT
office ready >"$HOME/ready.log"
jq -e '(.loaded.skills | index("github")) != null and (.loaded.skills | index("executor")) != null' "$HOME/ready.log"
pass "real OpenCode loaded namespaced plugins and their skills"
echo '{"url":"http://localhost:41440","envFile":"/home/dev/connection"}' >"$HOME/office/.office/executor/connection.json"
for i in 1 2; do
  rm -f "$HOME/"*.seen
  printf 'ghp_%s\n' "$(< /proc/sys/kernel/random/uuid)" >"$HOME/github"
  cat /proc/sys/kernel/random/uuid >"$HOME/executor"
  cat "$HOME/github" "$HOME/executor" >>"$HOME/needles"
  office secrets set github.GITHUB_TOKEN <"$HOME/github"
  printf 'EXECUTOR_TOKEN=%s\n' "$(<"$HOME/executor")" >"$HOME/key-next"
  mv "$HOME/key-next" "$HOME/connection"
  for n in {1..80}; do
    if test -e "$HOME/github.seen" && test -e "$HOME/executor.seen"; then break; fi
    sleep .2
  done
  test -e "$HOME/github.seen" && test -e "$HOME/executor.seen" || fail "MCP reload $i"
done
pass "loopback MCP receives readonly GitHub and Executor credentials before and after rotation"
bun -e '
const password = (await Bun.file("/home/dev/password").text()).trim()
const keys = (await Bun.file("/home/dev/needles").text()).trim().split("\n")
for (const route of ["config","info","mcp","plugin"]) {
  const res = await fetch(`http://127.0.0.1:4096/api/${route}`, {
    headers: { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}` }
  })
  const text=await res.text()
  if (!res.ok || keys.some(key=>text.includes(key))) process.exit(1)
}'
office secrets remove github.GITHUB_TOKEN
rm "$HOME/connection"
for n in {1..50}; do
  office ready >"$HOME/ready.log"
  if jq -e '.loaded.mcp == []' "$HOME/ready.log"; then break; fi
  sleep .2
done
jq -e '.loaded.mcp == []' "$HOME/ready.log"
ps axww -o args >"$HOME/args"
nix-store -qR "$gen" >"$HOME/closure"
nix-store -qR "$(nix-store -qd "$gen")" >>"$HOME/closure"
mapfile -t paths < <(sort -u "$HOME/closure")
test "${#paths[@]}" -gt 1
if LC_ALL=C grep -raFl -f "$HOME/needles" -- "${paths[@]}" "$HOME"/*.log "$HOME/args" "$HOME/.local/share" "$HOME/office"; then
  fail "canary leaked"
else
  test "$?" = 1
fi
pass "MCP removal and no credential in closure, inputs, workspace, logs, APIs or argv"
