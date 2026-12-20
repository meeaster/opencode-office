owner
with_opencode
sed -i '2i\
  office.opencode.enable = true;\
  office.windows.enable = true;\
  office.windows.appData = "/home/dev/Windows User/AppData/Roaming";\
  office.warming.desktopPlugin = true;' office.nix
commit desktop
export OFFICE_MANIFEST
OFFICE_MANIFEST=$(nix build --no-update-lock-file --no-link --print-out-paths .#homeConfigurations.personal.config.office.manifestFile)
activation() { nix eval --offline --no-update-lock-file --raw ".#homeConfigurations.personal.config.home.activation.$1.data"; }
linux_hook=$(activation officeDesktopPlugins)
activation officeWindows | grep -F 'libexec/office-windows sync'
sync_plugins() {
  bash -c "${linux_hook#run }" || return
  "$(jq -r .lifecycle.windows "$OFFICE_MANIFEST")" sync
}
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
sed -i '/office.warming.desktopPlugin/d' office.nix
commit withdraw
empty=$(nix build --no-update-lock-file --no-link --print-out-paths .#homeConfigurations.personal.config.office.manifestFile)
linux_hook=$(activation officeDesktopPlugins)
OFFICE_MANIFEST="$empty" sync_plugins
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
