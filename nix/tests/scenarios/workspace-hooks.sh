owner
root=$HOME/office
git init -q "$root"
cp office.nix empty
sed -i '1s/{ lib, ... }/{ config, pkgs, lib, ... }/; $d' office.nix
cat >>office.nix <<'EOF'
  office.commit-hooks.enable = true;
  office.tools.gitleaks.exposed = pkgs.writeShellScriptBin "gitleaks" ''
    echo invoked > /home/dev/scanner-wrapper
    exec ${config.office.tools.gitleaks.package}/bin/gitleaks "$@"
  '';
  office.tools.pre-commit.exposed = pkgs.writeShellScriptBin "pre-commit" ''
    echo invoked > /home/dev/hook-wrapper
    exec ${config.office.tools.pre-commit.package}/bin/pre-commit "$@"
  '';
  office.seeds.".pre-commit-config.yaml".source = ./checks.yaml;
  office.tools.gitleaks = { bins = [ "gitleaks" ]; floors.fixture = "8.30.1"; };
}
EOF
cat >checks.yaml <<'EOF'
repos:
  - repo: local
    hooks:
      - id: staged
        name: staged-scan
        entry: gitleaks git --pre-commit --redact --staged
        language: unsupported
        pass_filenames: false
EOF
commit scanner
gen=$(build)
"$gen/activate"
hook=$root/.git/hooks/pre-commit
test -x "$hook"
test -L "$hook"
git_program=$(command -v git)
mkdir "$HOME/decoy"
printf '#!/bin/sh\nexit 0\n' >"$HOME/decoy/gitleaks"
chmod +x "$HOME/decoy/gitleaks"
dummy="ghp_$(printf fixture | sha256sum | cut -c1-36)"
printf "github_token = %s\n" "$dummy" >"$root/dummy"
git -C "$root" add dummy .pre-commit-config.yaml
noninteractive() {
  PATH="$HOME/decoy" "$git_program" -C "$root" commit -qm probe
}
if noninteractive >"$HOME/result" 2>&1; then fail "scanner accepted dummy"; fi
grep 'staged-scan.*Failed' "$HOME/result"
test -s "$HOME/hook-wrapper"
test -s "$HOME/scanner-wrapper"
grep -i 'leaks found' "$HOME/result"
if grep -qFf <(printf '%s\n' "$dummy") "$HOME/result"; then fail "unredacted"; fi
echo clean >"$root/dummy"
git -C "$root" add dummy
noninteractive
pass "generation-bound pre-commit and gitleaks block dummy and allow clean commit with hostile PATH"
for change in 's/repo: local/repo: https:\/\/example.invalid\/hooks/' 's/language: unsupported/language: python/'; do
  sed "$change" checks.yaml >"$root/.pre-commit-config.yaml"
  git -C "$root" add .pre-commit-config.yaml
  if noninteractive >"$HOME/result" 2>&1; then fail "unsafe hook accepted"; fi
  grep -F 'blocked: remote pre-commit hooks and hook environment installation' "$HOME/result"
done
cp checks.yaml "$root/.pre-commit-config.yaml"
git -C "$root" add .pre-commit-config.yaml
pass "remote and environment-installing hooks refused before pre-commit"
cp empty office.nix
activate
test ! -L "$hook"
test -f "$root/.pre-commit-config.yaml"
"$gen/activate"
test -x "$hook"
pass "withdrawal removes only managed hook, rollback reinstalls"
rm "$hook"
echo owner >"$hook"
"$gen/activate" >"$HOME/activation" 2>&1
grep 'keeping owner hook' "$HOME/activation"
grep -x owner "$hook"
git -C "$root" config core.hooksPath custom
"$gen/activate" >"$HOME/activation" 2>&1
grep 'core.hooksPath set' "$HOME/activation"
test ! -e "$root/custom"
activate
grep -x owner "$hook"
pass "owner hook and core.hooksPath honored"
