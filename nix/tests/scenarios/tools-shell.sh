owner
export ZDOTDIR="$HOME/zdir" TERM=xterm-256color
mkdir -p "$ZDOTDIR" "$HOME/office/shell" "$HOME/fake"
echo 'export FROM_USER=yes' > "$ZDOTDIR/.zshrc"
cp "$ZDOTDIR/.zshrc" "$HOME/original"
sed -i '2i\  office.shell.enable = true;' office.nix
activate
cmp "$ZDOTDIR/.zshrc" "$HOME/original"
test ! -e "$HOME/.zshrc"
pass "no startup edit without consent"
jq -e '.acquisitions.sfw.version=="1.16.0" and .acquisitions["shell-font"].source=="nixpkgs"' "$MANIFEST"
find -L "$HOME/.nix-profile/share/fonts" -iname '*JetBrainsMono*.ttf' -print -quit | grep JetBrainsMono
screen=$(zsh -fic 'source "$HOME/.local/share/office/init.zsh"; whence -p npm')
grep -E 'exec .?/nix/store/[^ ]+-office-sfw-1.16.0/bin/sfw' "$screen"
pass "default wrappers bind the pinned firewall and the theme supplies a Nerd Font"
# With or without the separate seeds module, exercise the actual prompt.
cp "$(jq -r .seeds.shell "$MANIFEST")/p10k.zsh" "$HOME/office/shell/p10k.zsh"
echo 'export FROM_SEED=yes' >"$HOME/office/shell/interactive.zsh"
sed -i '2i\  office.shell.editZshrc = true; office.shell.firewallExecutable = "/home/dev/fake/sfw";' office.nix
activate
activate
test "$(grep -c init.zsh "$ZDOTDIR/.zshrc")" = 1
test -w "$ZDOTDIR/.zshrc" && test ! -L "$ZDOTDIR/.zshrc"
pass "consent respects ZDOTDIR and keeps one line"
for n in curl wget wslview; do
  printf '#!%s\necho called >> "$HOME/network"; exit 1\n' "$(command -v bash)" >"$HOME/fake/$n"
  chmod +x "$HOME/fake/$n"
done
PATH="$HOME/fake:$PATH" zsh -ic '
  print -r -- "$plugins"
  alias gst
  alias | grep bat
  print -rl -- ${(k)functions} | grep -E "^(p10k|_zsh_autosuggest_start|-fast-highlight-string-process)$"
  [[ $FROM_USER = yes && $FROM_SEED = yes && $BROWSER = wslview ]] &&
  (( $+aliases[gst] && $+functions[p10k] && $+functions[_zsh_autosuggest_start] && $+functions[-fast-highlight-string-process] ))
' >"$HOME/output" 2>&1 || { cat "$HOME/output"; exit 1; }
cat "$HOME/output"
test ! -e "$HOME/network"
test -s "$HOME/.cache/fast-syntax-highlighting/secondary_theme.zsh"
if zsh -ic 'npm --version' >"$HOME/missing" 2>&1; then fail "missing firewall"; fi
grep -F "blocked: Socket Firewall executable unavailable" "$HOME/missing"
printf '#!%s\necho "$@ $pnpm_config_minimum_release_age" > "$HOME/firewall"; exit 39\n' "$(command -v bash)" >"$HOME/fake/sfw"
chmod +x "$HOME/fake/sfw"
status=0
zsh -ic 'path=("$HOME/fake" $path); cd /tmp; npm --version' || status=$?
test "$status" = 39
grep -Fx 'npm --version 4320' "$HOME/firewall"
status=0
zsh -ic 'cd /tmp; cargo --version' || status=$?
test "$status" = 39
grep -Fx 'cargo --version 4320' "$HOME/firewall"
pass "missing firewall fails closed and npm and cargo propagate refusal after changing directory"
grep -E '^cat=.*/bat$' "$HOME/output"
pass "real prompt and four plugins, WSL fixture, no curl or wget at startup"
sed -i '2i\  office.shell.theme = "disabled"; office.shell.plugins = [ "zsh-autosuggestions" "git" ];' office.nix
sed -i '2i\  office.policy.minimumReleaseAgeHours = 0;' office.nix
activate
env -u UV_EXCLUDE_NEWER -u PIP_UPLOADED_PRIOR_TO zsh -ic '
  [[ $NPM_CONFIG_MIN_RELEASE_AGE = 0 && $pnpm_config_minimum_release_age = 0 &&
     -z $UV_EXCLUDE_NEWER && -z $PIP_UPLOADED_PRIOR_TO ]]'
pass "zero release age sets the npm and pnpm waits without exporting Python cutoffs"
zsh -ic '[[ "$plugins" = "zsh-autosuggestions git" && -z $ZSH_THEME ]] && (( !$+functions[p10k] ))'
test ! -e "$HOME/.nix-profile/bin/bat"
pass "plugin order, disabled theme and conditional bat"
git restore office.nix
activate
test ! -e "$HOME/.local/share/office/init.zsh"
grep FROM_USER "$ZDOTDIR/.zshrc"
grep FROM_SEED "$HOME/office/shell/interactive.zsh"
pass "withdrawal keeps personal files"
