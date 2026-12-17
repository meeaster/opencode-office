owner
(source "$TESTS/fixtures/n3/claude.sh" agents)
sed -i '2i\  office.toolsLock = ./tools.lock.json;\n  office.tools.claude.source = "upstream";' office.nix
sed -i '$i\  office.claude = { enable = true; provision = true; };\n  office.opencode.enable = true;' office.nix
commit provision
if nix eval --no-update-lock-file --raw .#homeConfigurations.personal.activationPackage.drvPath >log 2>&1; then fail "silent license acceptance"; fi
grep 'requires explicit office.claude.acceptLicense' log
sed -i 's/provision = true;/provision = true; acceptLicense = true;/' office.nix
commit consent
activate
exe=$(jq -er '.claude.executable | select(startswith("/nix/store/"))' "$MANIFEST")
test "$exe" = "$(jq -er .tools.claude.bins.claude "$MANIFEST")"
grep -F OPENCODE_CLAUDE_PATH "$(command -v opencode)" | grep -F "$exe"
jq -e '.tools.claude.source=="upstream" and .tools.claude.recipe=="claude-code" and .tools.claude.version=="2.1.331"' "$MANIFEST"
mkdir decoy
printf '#!%s\ntouch "$HOME/wrong"; exit 1\n' "$(command -v bash)" >decoy/claude
chmod +x decoy/claude
export PATH="$PWD/decoy:$PATH"
"$exe" --version | grep -F "$(jq -er .tools.claude.version "$MANIFEST")"
test ! -e "$HOME/wrong"
# Exercise the generated scripts with only their exec targets redirected.
cat >recorder <<'SH'
#!/usr/bin/env bash
set -eu
[[ $DISABLE_AUTOUPDATER == 1 && $CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC == 1 && -z ${FORCE_AUTOUPDATE_PLUGINS:-} ]]
[[ $1 == --plugin-dir && $2 == "$(jq -r .claude.configDir "$MANIFEST")" && $3 == --mcp-config && $4 == "$(jq -r .claude.mcp "$MANIFEST")" ]]
echo "$*" >"$HOME/record"
SH
sed -E "s|^  *exec /nix/store/[^ ]+/bin/claude |exec $PWD/recorder |;s|^exec /nix/store/[^ ]+/bin/claude |exec $PWD/recorder |" "$exe" >guard
grep -F "exec $PWD/recorder " guard
sed "s|exec $exe |exec $PWD/guard |" "$(command -v office-claude)" >launch
grep -F "exec $PWD/guard " launch
chmod +x guard launch recorder
for script in ./launch ./guard; do
  for cmd in "-- update" "-- plugin install x" "install"; do
    if "$script" $cmd 2>err; then fail "Claude installer reached"; fi
    grep 'blocked: Claude' err
    test ! -e "$HOME/record"
  done
done
FORCE_AUTOUPDATE_PLUGINS=1 ./launch -p hello
grep -F -- '-p hello' "$HOME/record"
test ! -e "$HOME/wrong"
pass "explicit consent, screened Claude version, generation paths, recorder argv and disabled native updates"
