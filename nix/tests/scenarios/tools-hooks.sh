owner
mkdir "$HOME/office"
git -C "$HOME/office" init -q
sed -i '2i\  office.secret-scanning.enable = true;' office.nix
activate
jq -e '.tools.gitleaks and (.seeds[".pre-commit-config.yaml"] == null)' "$MANIFEST"
gitleaks version
pass "standalone scanner has no hook"
sed -i '2i\  office.commit-hooks.enable = true;' office.nix
activate
# In a standalone collection the seed writer belongs to the workspace module.
cfg="$HOME/office/.pre-commit-config.yaml"
if [[ ! -e $cfg ]]; then
  install -m644 "$(jq -er '.seeds[".pre-commit-config.yaml"]' "$MANIFEST")" "$cfg"
  activate
fi
office check
(
  cd "$HOME/office"
  git add .
  git commit -m clean
  mkdir "$HOME/wrong"
  printf '#!/bin/sh\nexit 0\n' >"$HOME/wrong/gitleaks"
  chmod +x "$HOME/wrong/gitleaks"
  dummy="ghp_$(printf 'office-dummy' | sha256sum | cut -c1-36)"
  printf 'github_token=%s\n' "$dummy" >fake.txt
  git add fake.txt
  if PATH="$HOME/wrong:$PATH" git commit -m leak >"$HOME/scan" 2>&1; then fail "leak committed"; fi
  if grep -Fq "$dummy" "$HOME/scan"; then fail "unredacted secret"; fi
  grep -i 'leaks found' "$HOME/scan"
  test "$(git log -1 --format=%s)" = clean
)
pass "clean commit allowed, staged canary blocked and redacted despite hostile PATH"
file="$HOME/office/.git/hooks/pre-commit"
echo custom >"$file"
activate
grep -Fx custom "$file"
if office check; then fail "custom hook not diagnosed"; fi
rm "$file"
git -C "$HOME/office" config core.hooksPath ./custom
activate
test ! -e "$file"
if office check; then fail "hooksPath not diagnosed"; fi
pass "custom hooks and hooksPath preserved"
git -C "$HOME/office" config --unset core.hooksPath
activate
test -x "$file"
git restore office.nix
activate
test ! -e "$file"
test -f "$cfg"
pass "withdrawal removes the unedited dispatcher and preserves editable config"
