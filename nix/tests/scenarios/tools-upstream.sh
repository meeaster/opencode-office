# Fixture only: synthetic executables and direct store staging stand in for
# policy admit. Exercise selection and packaging without fetching any release.
owner
manifest() { nix eval --no-update-lock-file --json .#homeConfigurations.personal.config.office.manifest.tools; }
reject() {
  if manifest >error 2>&1; then fail "accepted $1"; fi
  grep -F "$1" error
}
sed -i '2i\  office.catalog = [ "uv" ];' office.nix
manifest | jq -e '.uv | .source == "nixpkgs" and .recipe == null and .hold == null and (.bins | has("uvx"))'
sed -i '2i\  office.tools.uv.source = "upstream";' office.nix
reject 'run office update'
echo '{"version":1,"tools":{"uv":{"version":"3.2.1","published":"2099-01-01T00:00:00Z","systems":{}}}}' >tools.lock.json
sed -i '2i\  office.toolsLock = ./tools.lock.json;' office.nix
commit missing-system
reject 'run office update'
pass "stock works without a lock; upstream requires a pin for the host"

# Exercise both ELF patch paths with a harmless program from the locked input.
hello=$(nix build --impure --no-link --print-out-paths --expr '
  (import (builtins.getFlake "git+file:///src").inputs.nixpkgs {}).hello')
elfVersion=$("$hello/bin/hello" --version | awk 'NR == 1 { print $NF }')
# Archive paths chosen independently of the recipes.
stage() {
  local id=$1 url=$2 algo=$3 hash version=3.2.1
  shift 3
  mkdir -p "$HOME/stage/$id"
  pushd "$HOME/stage/$id"
  for file in "$@"; do
    mkdir -p "$(dirname "$file")"
    if [[ $algo == sha512 ]]; then
      cp "$hello/bin/hello" "$file"
      version=$elfVersion
      continue
    fi
    printf '#!%s\necho "%s v3.2.1 $*"\n' "$(command -v bash)" "$id" >"$file"
  done
  if [[ $1 != source ]]; then tar czf source "$@"; fi
  hash=$(nix hash file --type "$algo" source)
  nix-store --add-fixed "$algo" source
  popd
  jq --arg version "$version" --arg id "$id" --arg url "$url" --arg hash "$hash" '
    .tools[$id] = {$version,published:"2099-01-01T00:00:00Z",systems:{"x86_64-linux":{$url,$hash}}}
  ' tools.lock.json >next
  mv next tools.lock.json
}
gh=https://github.com
npm=https://registry.npmjs.org
stage uv "$gh/astral-sh/uv/releases/download/3.2.1/uv-x86_64-unknown-linux-musl.tar.gz" sha256 uv-x86_64-unknown-linux-musl/{uv,uvx}
stage ghui "$gh/kitlangton/ghui/releases/download/v3.2.1/ghui-linux-x64.tar.gz" sha256 ghui
stage terragrunt "$gh/gruntwork-io/terragrunt/releases/download/v3.2.1/terragrunt_linux_amd64" sha256 source
stage codex "$gh/openai/codex/releases/download/rust-v3.2.1/codex-x86_64-unknown-linux-musl.tar.gz" sha256 codex-x86_64-unknown-linux-musl
stage opencode "$gh/anomalyco/opencode/releases/download/v3.2.1/opencode-linux-x64.tar.gz" sha256 opencode
stage pnpm "$npm/@pnpm/exe.linux-x64/-/exe.linux-x64-$elfVersion.tgz" sha512 package/pnpm
stage claude-code "$npm/@anthropic-ai/claude-code-linux-x64/-/claude-code-linux-x64-$elfVersion.tgz" sha512 package/claude
sed -i 's/office.catalog = .*/office.catalog = [ "uv" "ghui" "terragrunt" "pnpm" ];/' office.nix
sed -i '$d' office.nix
cat >>office.nix <<'NIX'
  office.opencode.enable = true;
  office.codex.enable = true;
  office.claude = { enable = true; provision = true; acceptLicense = true; };
  office.tools.uv.hold = "3.2.1";
  office.tools.ghui.source = "upstream";
  office.tools.terragrunt.source = "upstream";
  office.tools.pnpm.source = "upstream";
  office.tools.opencode.source = "upstream";
  office.tools.codex.source = "upstream";
  office.tools.claude.source = "upstream";
}
NIX
commit fixtures
sed -i 's/hold = "3.2.1"/hold = "3.2.2"/' office.nix
reject "matching hold 3.2.2"
git restore office.nix
sed -i 's|github.com/astral-sh|example.invalid/astral-sh|' tools.lock.json
reject 'publisher URL or integrity mismatch'
git restore tools.lock.json
manifest >selected
jq -e --arg elfVersion "$elfVersion" '.pnpm.version == $elfVersion and .claude.version == $elfVersion and
  .uv.hold == "3.2.1" and .claude.recipe == "claude-code" and
  ([.[] | select(.source=="upstream")] | length == 7 and all(.[]; .recipe and .version==.provenance.version and .provenance.hash))' selected
pass "all seven selected through Home Manager; reject unexpected publisher"

packages='let o = (builtins.getFlake (toString ./.)).homeConfigurations.personal.config.office;
  in map (name: o.tools.${name}.exposed) [ "claude" "codex" "opencode" "ghui" "terragrunt" "pnpm" "uv" ]'
nix build --impure --no-link --print-out-paths --expr "$packages" | sort >built
test "$(wc -l <built)" = 7
while read -r package; do
  for bin in "$package"/bin/*; do
    case ${bin##*/} in
      claude|pnpm) "$bin" --greeting=fixture | grep -Fx fixture ;;
      *) "$bin" fixture | grep -F 'v3.2.1 fixture' ;;
    esac
  done
done <built
for bin in uv uvx; do
  "$(jq -r --arg bin "$bin" '.uv.bins[$bin]' selected)" fixture | grep -F 'uv v3.2.1 fixture'
done
nix build --offline --impure --no-link --print-out-paths --expr "$packages" | sort | diff - built
pass "synthetic staged assets: seven installs, executable names, smoke and offline replay"
# Existing recipes require a complete stable token on stdout.
cp tools.lock.json "$HOME/good"
for diagnostic in 'echo "terragrunt v3.2.1-rc.1"' 'echo wrong; echo "terragrunt v3.2.1" >&2'; do
  printf '#!%s\necho smoke-probe\n%s\n' "$(command -v bash)" "$diagnostic" >"$HOME/source"
  nix-store --add-fixed sha256 "$HOME/source"
  jq --arg hash "$(nix hash file "$HOME/source")" '.tools.terragrunt.systems."x86_64-linux".hash=$hash' "$HOME/good" >tools.lock.json
  if nix build --offline --impure --no-link -L --expr "$packages" >error 2>&1; then fail "accepted $diagnostic"; fi
  grep -F 'smoke-probe' error
done
cp "$HOME/good" tools.lock.json
pass "prerelease suffix and matching stderr diagnostic do not satisfy a stable smoke"
sed -i 's/sha256-[A-Za-z0-9+/]*=/sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=/' tools.lock.json
if nix build --offline --impure --no-link -L --expr "$packages" >error 2>&1; then fail "unstaged bytes built"; fi
grep -F 'run office policy admit' error
pass "unavailable fixed output refuses without a downloader"
