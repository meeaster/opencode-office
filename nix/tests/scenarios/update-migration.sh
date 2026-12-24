# Model the installed controller's original seven trusted identities. The
# evaluated profile, release assets, staging and Home Manager builds are real.
mkdir config
cd config
cp -R /src/{flake.nix,flake.lock,nix,packages} .
cp "$TESTS/fixtures/n3/new.json" tools.lock.json
sed -i '/^      overlays.default/i\
      homeConfigurations.personal = self.lib.mkOffice { inputs = { inherit self; }; modules = [ ./nix/template/office.nix ./selection.nix ]; };' flake.nix
cat >selection.nix <<'NIX'
{ ... }: {
  office.toolsLock = ./tools.lock.json;
  office.opencode.enable = true;
  office.tools.opencode.source = "upstream";
  office.agent-desktop.enable = true;
}
NIX
git init -q; commit original
nix eval --offline --no-update-lock-file --json .#homeConfigurations.personal.config.office.manifest >"$HOME/new"
jq '.admissionRecipes |= {opencode,uv,ghui,terragrunt,pnpm,codex,"claude-code"}' "$HOME/new" >"$HOME/old"
admit() {
  OFFICE_MANIFEST="$HOME/$1" bun --no-install --no-env-file /src/nix/helper/main.ts policy admit .#personal --json >"/out/$2.json"
}
admit old baseline || { jq .reasons /out/baseline.json; fail baseline; }
gen=$(build)
installed="$gen/home-files/.local/share/office/current.json"
cmp "$TESTS/fixtures/n3/new.json" tools.lock.json
jq -e '.tools.opencode.recipe=="opencode" and .tools.opencode.version=="2.5.1" and
  (.tools["agent-desktop-windows"] | .recipe==null and .version=="1.3.1" and .source=="upstream-release")' "$installed"
launcher=$(jq -er '.tools["agent-desktop-windows"].bins["agent-desktop"]' "$installed")
raw=$(nix eval --offline --raw .#homeConfigurations.personal.config.office.tools.agent-desktop-windows.package.outPath)
test "$launcher" = "$raw/bin/agent-desktop"
test -x "$launcher"
test "$(readlink -f "$gen/home-path/bin/agent-desktop")" = "$launcher"
digest=$(jq -er '.[]|select(.version=="1.3.1")|.digests["agent-desktop.exe"]|ltrimstr("sha256:")' packages/agent-desktop/releases.json)
echo "$digest  $raw/agent-desktop.exe" | sha256sum -c
grep -F "$digest " "$launcher"
pass "original allowlist admits controller with v1 lock and packaged Agent Desktop executable and launcher"
cp "$installed" "$HOME/new"
bun --no-install -e '
  const file="tools.lock.json", lock=await Bun.file(file).json()
  const {version,url,sha256,releaseDate}= (await Bun.file(process.env.HOME+"/new").json()).tools["agent-desktop-windows"].provenance
  const hash="sha256-"+Buffer.from(sha256,"hex").toString("base64")
  lock.tools["agent-desktop-windows"]={version,published:releaseDate,systems:{"x86_64-linux":{url,hash}}}
  await Bun.write(file,JSON.stringify(lock))
'
sed -i '2i\  office.tools.agent-desktop-windows.source = "upstream";' selection.nix
commit opt-in
if admit old refused; then fail "old trust admitted new recipe"; fi
jq -e '.tools["agent-desktop-windows"].reason|contains("unapproved recipe: agent-desktop-windows")' /out/refused.json
admit new selected || { jq .reasons /out/selected.json; fail opt-in; }
gen=$(build)
upstream=$(jq -er '.tools["agent-desktop-windows"] | select(.recipe=="agent-desktop-windows") | .bins["agent-desktop"]' \
  "$gen/home-files/.local/share/office/current.json")
test "$launcher" != "$upstream"
test -x "$upstream"
test "$(readlink -f "$gen/home-path/bin/agent-desktop")" = "$upstream"
grep -F "$digest " "$upstream"
cmp "$raw/agent-desktop.exe" "$(dirname "$upstream")/../agent-desktop.exe"
if "$upstream" --version 2>diagnostic; then fail "unexpected Windows interop"; fi
grep -F "requires Windows and WSL interop" diagnostic
pass "old trust refuses opt-in; installed controller admits new recipe and exposes verified Windows launcher"

# An ordinary owner override wraps package/bin, with no knowledge of how
# each module installs its runtime. Keep the same wrappers across opt-in.
cat >selection.nix <<'NIX'
{ config, pkgs, ... }:
let
  wrap = id: bin: pkgs.writeShellScriptBin bin ''
    echo "owner: ${bin}" >&2
    exec ${config.office.tools.${id}.package}/bin/${bin} "$@"
  '';
in {
  office.toolsLock = ./tools.lock.json;
  office.agent-desktop.enable = true;
  office.browser = { enable = true; systemChrome = true; browse = false; };
  office.baku.enable = true;
  office.tools.baku.exposed = wrap "baku" "ba";
  office.tools.agent-browser.exposed = wrap "agent-browser" "agent-browser";
  office.tools.agent-desktop-windows.exposed = wrap "agent-desktop-windows" "agent-desktop";
}
NIX
wrapped() {
  local gen record id bin exe runtime
  gen=$(build) || return 1
  record="$gen/home-files/.local/share/office/current.json"
  nix eval --offline --impure --json --expr '
    let o = (builtins.getFlake (toString ./.)).homeConfigurations.personal.config.office;
    in {
      packages = builtins.mapAttrs (_: t: t.package.outPath) o.tools;
      browser = builtins.head o.agent.mcp.agent-browser.command;
      desktop = builtins.head o.agent.mcp.agent-desktop.command;
      skill = o.agent.skills.baku.source;
    }' >"$HOME/paths"
  jq -e --slurpfile paths "$HOME/paths" --arg mode "$1" '
    .tools as $t | $paths[0] as $p |
    ($t | length == 3 and all(.[]; (if $mode=="packaged" then .recipe==null else .recipe!=null end))) and
    $p.browser==$t["agent-browser"].bins["agent-browser"] and
    $p.desktop==$t["agent-desktop-windows"].bins["agent-desktop"] and
    $p.skill==($p.packages.baku+"/runtime/skills/baku")' "$record"
  for id in baku agent-browser agent-desktop-windows; do
    bin=$(jq -er --arg id "$id" '.tools[$id].bins|keys|first' "$record")
    exe=$(jq -er --arg id "$id" --arg bin "$bin" '.tools[$id].bins[$bin]' "$record")
    runtime=$(jq -er --arg id "$id" '.packages[$id]' "$HOME/paths")
    test "$(readlink -f "$gen/home-path/bin/$bin")" = "$exe"
    grep -F "exec $runtime/bin/$bin " "$exe"
    case "$id" in
      baku)
        test -s "$runtime/runtime/skills/baku/SKILL.md"
        "$exe" --version 2>err | grep -F 'ba 0.6.1' ;;
      agent-browser)
        grep -F AGENT_BROWSER_EXECUTABLE_PATH "$runtime/bin/$bin" | grep -F /usr/bin/google-chrome-stable
        "$exe" --version 2>err | grep -F 0.43.0 ;;
      agent-desktop-windows)
        grep -F "$digest " "$runtime/bin/$bin"
        if "$exe" --version 2>err; then fail "unexpected Windows interop"; fi
        grep -F "requires Windows and WSL interop" err ;;
    esac
    grep -Fx "owner: $bin" err
  done
  rm err
  pass "$1: profile, applied record and MCP use owner wrappers around runnable module packages"
}
commit wrapped
admit old wrapped-packaged || { jq .reasons /out/wrapped-packaged.json; fail wrapped-packaged; }
wrapped packaged
bun --no-install -e '
  const file="tools.lock.json", lock=await Bun.file(file).json()
  const pins=Object.values(await Bun.file("nix/policy/releases.json").json())
  for (const [id,asset] of [["baku","baku-0.6.1-linux-x64.tar.zst"],["agent-browser","agent-browser-linux-musl-x64"]]) {
    const {version,url,hash,releaseDate}=pins.find(p=>p.url.endsWith("/"+asset))
    lock.tools[id]={version,published:releaseDate,systems:{"x86_64-linux":{url,hash:"sha256-"+Buffer.from(hash,"hex").toString("base64")}}}
  }
  await Bun.write(file,JSON.stringify(lock))
'
for id in baku agent-browser agent-desktop-windows; do
  sed -i "/^in {/a\\  office.tools.$id.source = \"upstream\";" selection.nix
done
commit wrapped-upstream
admit new wrapped-upstream || { jq .reasons /out/wrapped-upstream.json; fail wrapped-upstream; }
wrapped upstream
