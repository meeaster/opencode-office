# Real template and personal module. Metadata projection only; native-releases
# covers discovery, staging and executable behavior against the publishers.
owner
nix eval --offline --no-update-lock-file --json .#officeSelections.personal.tools | jq -e '.=={}'
nix eval --offline --no-update-lock-file --json .#homeConfigurations.personal.config.office.manifest | jq -e '.tools=={} and .services=={}'
cp -R /src/nix/examples/personal/{office.nix,packages} .
commit personal
nix eval --offline --no-update-lock-file --json .#officeSelections.personal | tee "$HOME/profile.json" | jq -e '
  .tools.uv.source=="upstream" and .tools.uv.hold==null and
  .tools.opencode.hold=="2.5.1" and .tools.claude==null and .tools.ripgrep.source=="nixpkgs"'
pass "real minimal and personal selections before the first lock"
OFFICE_MANIFEST="$HOME/profile.json" bun --no-install --no-env-file /src/nix/helper/main.ts update --lock >"$HOME/tools.lock.json"
cp "$HOME/tools.lock.json" .
commit proposal
nix eval --offline --no-update-lock-file --json .#homeConfigurations.personal.config.office.manifest | jq -e '
  .tools.opencode.version=="2.5.1" and .tools.uv.source=="upstream" and .tools.jq.bins.jq and .tools.jq.source=="configured" and
  .jobs["office-update"].schedule=="daily" and .update.keepGenerations==5 and .claude==null'
jq -n '{answer:42}' | "$(nix build --offline --no-link --print-out-paths --no-update-lock-file .#homeConfigurations.personal.config.office.tools.jq.package)/bin/jq" -r .answer | grep -Fx 42
pass "real metadata proposal and evaluation, local jq recipe on stock jq; no upstream payload requested"
