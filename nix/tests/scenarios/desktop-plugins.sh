owner
with_opencode
sed -i '2i\
  office.opencode.enable = true;\
  office.opencode.windowsAppData = "/home/dev/Windows User/AppData/Roaming";\
  office.warming.desktopPlugin = true;' office.nix
commit desktop
export OFFICE_MANIFEST
OFFICE_MANIFEST=$(nix build --no-update-lock-file --no-link --print-out-paths .#homeConfigurations.personal.config.office.manifestFile)
nix eval --offline --no-update-lock-file --raw .#homeConfigurations.personal.config.home.activation.officeDesktopPlugins.data | grep -F 'opencode-desktop sync-plugins'
sync_plugins() { bun --no-install /src/nix/helper/main.ts opencode-desktop sync-plugins; }
linux="$HOME/.local/share/rune-opencode.stable/plugins"
windows="$HOME/Windows User/AppData/Roaming/rune-opencode.stable/plugins"
sync_plugins
test ! -e "$windows"
test -s "$linux/office-warming/init.js"
pass "Linux installation with Windows absent, activation hook evaluated only"
for root in "$linux" "$windows"; do
  mkdir -p "$root/office-manual" "$root/other"
  echo mine >"$root/office-manual/init.js"
  ln -s "$root/office-manual" "$root/office-link"
  echo mine >"$root/other/init.js"
done
sync_plugins
for root in "$linux" "$windows"; do
  test -w "$root/office-warming/init.js"
  touch "$root/office-warming/obsolete"
done
sync_plugins
for root in "$linux" "$windows"; do
  test ! -e "$root/office-warming/obsolete"
  for file in init.js plugin.toml icons/flame.svg; do
    cmp "/src/packages/warming/rune/$file" "$root/office-warming/$file"
    test ! -L "$root/office-warming/$file"
  done
done
pass "same regular files installed and refreshed on Linux and simulated mounted Windows profile"
mkdir "$HOME/empty"
jq --arg dir "$HOME/empty" '.desktopPlugins.source = $dir' "$OFFICE_MANIFEST" >empty.json
OFFICE_MANIFEST="$PWD/empty.json" sync_plugins
for root in "$linux" "$windows"; do
  test ! -e "$root/office-warming"
  grep -Fx mine "$root/office-link/init.js"
  grep -Fx mine "$root/other/init.js"
done
ln -s "$windows/office-manual" "$windows/office-warming"
if sync_plugins 2>error; then fail "overwrote unowned symlink"; fi
grep -F 'Refusing to replace unmanaged' error
grep -Fx mine "$windows/office-warming/init.js"
pass "withdrawal preserves unrelated plugins and refuses a same-name symlink"
