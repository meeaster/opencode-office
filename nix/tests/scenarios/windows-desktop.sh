owner
sed -i '$d' office.nix
cat >>office.nix <<'NIX'
  office.desktop.enable = true;
  office.desktop.apis.fixture = ./api.mjs;
  office.desktop.pages.fixture = ./page;
  office.tools.jq = { bins = [ "jq" ]; floors.fixture = "1.7"; };
  office.opencode.enable = true;
  office.baku.enable = true;
  office.opencode.server = {
    enable = true;
    passwordSecret = "test";
    environment.OPENCODE_DISABLE_MODELS_FETCH = "1";
  };
  office.secrets.test.path = "/home/dev/password";
}
NIX
cp -R /src/packages/knowledge/desktop/ui page
cat >api.mjs <<'JS'
export function handle({office, path, tools}) {
  return Response.json({office:office.name, path, version:Bun.spawnSync([tools.jq.bins.jq, "--version"]).stdout.toString(), marker:"v1"})
}
export function events({invalidate}) { setInterval(() => invalidate("updated"), 250) }
JS
commit desktop
umask 077
cat /proc/sys/kernel/random/uuid >"$HOME/password"
activate
workspace=$(office-desktop workspace)
grep '("fixture", page0::page())' "$workspace/app/src/pages.rs"
grep 'office-packages' "$workspace/app/Cargo.toml"
test -s "$workspace/rune/crates/rune/Cargo.toml"
cargo-xwin --version
if office-desktop open 2>"$HOME/err"; then fail "unexpected host"; fi
grep 'WSL interop' "$HOME/err"
pass "assembled Rune app and native package pages, built cargo-xwin, missing host diagnosed"
connection=$(jq -r .desktop.connection "$MANIFEST")
test ! -e "$connection"
start() {
  local unit
  unit=$(jq -r ".services.$1.unit" "$MANIFEST")
  setsid "$(sed -n 's/^ExecStart=//p' "$unit")" >"$HOME/$1.log" 2>&1 </dev/null &
  pid=$!
}
start desktop
desktop=$pid
trap 'kill -- -"$desktop" 2>/dev/null || :' EXIT
curl -fsS --retry 6 --retry-connrefused http://127.0.0.1:47831/health | jq -e --argjson pid "$desktop" '.office == "personal" and .launcher == $pid'
office-desktop check
test "$(stat -c %a "$connection")" = 600
jq -er .token "$connection" >"$HOME/canary"
export connection
api() {
  marker=$1 bun --no-env-file --config=/dev/null -e '
const {token,port} = await Bun.file(process.env.connection).json()
if (!/^[a-f0-9]{64}$/.test(token)) throw Error("missing private token")
const url = `http://127.0.0.1:${port}`
async function check(path, status, method = "GET", headers = {}) {
  const res = await fetch(url + path, {headers:{authorization:`Bearer ${token}`, ...headers}, method, signal:AbortSignal.timeout(4000)})
  if (res.status !== status) throw Error(`expected ${status}, got ${res.status}`)
  return res
}
await check("/api/fixture",401,"GET",{authorization:""})
await check("/api/fixture",403,"GET",{origin:"https://example.invalid"})
await check("/api/fixture",405,"POST")
await check("/api/missing",404)
const api = await (await check("/api/fixture/nested",200)).json()
if (api.path !== "/nested" || api.office !== "personal" || !api.version.startsWith("jq-") || api.marker !== process.env.marker) throw Error("incorrect API response")
const {packages} = await (await check("/api/office/packages",200)).json()
if (!packages.some(p => p.name === "cargo-xwin")) throw Error("missing package")
for (let i=0; i<2; i++) {
  const reader = (await check("/events",200)).body.getReader()
  let text = ""
  while (!text.includes("updated")) text += new TextDecoder().decode((await reader.read()).value)
  if (!text.includes("\"ready\":[\"fixture\"]") || !text.includes("\"owner\":\"fixture\"")) throw Error("incorrect events")
  await reader.cancel()
}'
}
api v1
test "$(curl -s -H 'Host: invalid.example' -o /dev/null -w '%{http_code}' http://127.0.0.1:47831/health)" = 403
pass "authenticated read-only API, Host/Origin, active tool, events and reconnect"
start opencode
server=$pid
trap 'kill -- -"$desktop" -"$server" 2>/dev/null || :' EXIT
office ready --timeout 45 | jq -e '.loaded.skills | contains(["baku","style-pack","office-desktop"])'
kill -- -"$server"
pass "real OpenCode discovered Desktop, Baku and style-pack"
sed -i s/v1/v2/ api.mjs
commit changed
activate
if office-desktop check; then fail "accepted stale server"; fi
api v1
kill -- -"$desktop"
wait "$desktop" || test "$?" = 143
start desktop
desktop=$pid
trap 'kill -- -"$desktop" 2>/dev/null || :' EXIT
curl -fsS --retry 6 --retry-connrefused http://127.0.0.1:47831/health >/dev/null
office-desktop check
api v2
jq -er .token "$connection" | cmp - "$HOME/canary"
ps axww -o args >"$HOME/args"
if LC_ALL=C grep -raFl -f "$HOME/canary" /nix/store "$HOME"/*.log "$HOME/args" "$MANIFEST"; then
  fail "connection token leaked"
else
  test "$?" = 1
fi
pass "stale API detected; changed handler after restart; token preserved outside store, logs and argv"
