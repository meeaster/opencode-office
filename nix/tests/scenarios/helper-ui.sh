# Drive the real lifecycle up to a simulated nix-store failure.
mkdir bin
cat >bin/systemctl <<'EOF'
#!/bin/sh
printf 'LoadState=not-found\nActiveState=inactive\n'
EOF
cat >bin/nix-store <<'EOF'
#!/bin/sh
seq 1 30 >&2
exit 1
EOF
chmod +x bin/*
export PATH="$HOME/bin:$PATH" OFFICE_MANIFEST="$HOME/ui.json"
jq -n --arg home "$HOME" '{name:"test", dir:$home, stateDir:($home+"/state"),
  machine:{managing:true,claim:($home+"/ui.json")}, lifecycle:{}, tools:{},
  services:{sample:{unit:"/nix/store/00000000000000000000000000000000-test"}}}' >"$OFFICE_MANIFEST"
cli() { bun --no-install --no-env-file /src/nix/helper/main.ts "$@"; }
if cli up >out 2>err; then fail "ignored failed root"; fi
test ! -s out
log=$(sed -n 's/^Nix log: //p' err)
[[ $log == "$HOME/state/logs/"*.log && $(stat -c %a "$log") == 600 ]]
seq 1 30 | cmp - "$log"
seq 11 30 | cmp - <(grep -E '^[0-9]+$' err)
if grep -q $'\033' err; then fail "terminal escapes in redirected output"; fi
if cli --verbose up >out 2>err; then fail "ignored verbose failure"; fi
seq 1 30 | cmp - <(grep -E '^[0-9]+$' err)
cli status --json >out 2>err
test ! -s err
jq -e '.name=="test" and .desired.services==["sample"]' out
pass "private lifecycle log, bounded failure tail, live verbose output and clean JSON"
