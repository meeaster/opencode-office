# Disagree with the reviewed hash even after the real assets have been admitted.
cd /src
sed -i 's/"hash": "[a-f0-9]*"/"hash": "invalid"/' nix/modules/tools/project-pins.json
if nix develop --no-update-lock-file . --command true >"$HOME/result" 2>&1; then
  fail "unapproved development release reached the shell"
fi
grep -F 'Unapproved Office project release:' "$HOME/result" || { tail -25 "$HOME/result"; fail "unexpected refusal"; }
pass "project releases must match the approved acquisition record"
