owner
cat >office.nix <<'NIX'
{ pkgs, ... }: {
  home = { username = "dev"; homeDirectory = "/home/dev"; stateVersion = "26.11"; };
  office.name = "personal";
  office.workspace.repos.demo.description = "Local checkout";
  office.cli.commands.hello = {
    description = "Greet the caller";
    executable = pkgs.writeShellScript "hello" ''
      read -r input
      printf '%s\n' "$input" "$OFFICE_MANIFEST" "$OFFICE_ROOT" "$@"
      echo diagnostic >&2
      exit 23
    '';
  };
}
NIX
activate
office --help >help
cat help
grep -Fx 'Core:' help
grep -Fx '  apply  update  up  down  status  check' help
grep -Fx 'Modules:' help
sed '1,/^Modules:$/d' help >modules
printf '  hello  Greet the caller\n  repos  Sync and check repositories and references\n' | cmp - modules
for verb in apply update up down status check policy release; do
  office "$verb" --help >usage 2>err
  grep -F "Usage: office $verb" usage
  test ! -s err
done
for verb in ready workspace run-job seeds opencode-desktop; do
  if office "$verb" --help >out 2>err; then fail "unexpected command: $verb"; fi
done
pass "core help succeeds and only enabled modules appear"
rc=0
office hello 'two words' --verbose <<<world >out 2>err || rc=$?
test "$rc" = 23
printf '%s\n' world "$MANIFEST" "$HOME/office" 'two words' --verbose | cmp - out
grep -Fx diagnostic err
pass "custom executable receives environment, argv and stdio and returns its status"
sed -i '/workspace.repos/d' office.nix
activate
office --help >help
grep -Fx '  hello  Greet the caller' help
if grep -q repos help || office repos check; then fail "disabled module"; fi
sed -i 's/commands.hello/commands.apply/' office.nix
if build >out 2>err; then fail "reserved command"; fi
grep -F 'office.cli.commands.apply: invalid or reserved office command name' err
pass "withdrawn command disappears and core names are reserved"

cat >office.nix <<'NIX'
{ ... }: {
  home = { username = "dev"; homeDirectory = "/home/dev"; stateVersion = "26.11"; };
  office = {
    name = "personal";
    executor.enable = true;
    workspace.repos.demo.description = "Local checkout";
    workspace.references.demo.url = "/home/dev/source.git";
    windows.enable = true;
    opencode = { enable = true; windowsDesktop = true; };
  };
}
NIX
# Evaluate only the command registry: no tool or service installation.
cp "$TESTS/fixtures/n3/new.json" tools.lock.json
git add tools.lock.json
sed -i '2i\  office.toolsLock = ./tools.lock.json;' office.nix
nix eval --offline --no-update-lock-file --json .#homeConfigurations.personal.config.office.manifest.cli.commands >commands
jq -e 'keys == ["apps","compose","references","repos","secrets"]' commands
jq --slurpfile commands commands '.cli.commands = $commands[0]' "$MANIFEST" >typical.json
OFFICE_MANIFEST="$PWD/typical.json" office --help
pass "enabled built-in modules contribute their own commands"
