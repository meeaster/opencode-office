fixture_admit AWS
owner
(source "$TESTS/fixtures/n3/claude.sh" agents)
activate
jq -e '
  (.machine.managing | not) and
  ([.tools,.services,.lifecycle,.checks,.secrets,.jobs,.seeds,.jobPrograms] | all(. == {})) and
  ([.agent,.opencode,.claude,.codex,.workspace,.compose,.applied,.desktop] | all(. == null))
' "$MANIFEST"
test ! -e "$HOME/.local/state/office/machine.json"
test ! -e "$HOME/office"
office check
pass "importing all modules leaves the helper and manifest only"

git init -q "$HOME/office"
umask 077
echo fixture >"$HOME/server-password"
sed -i '$d' office.nix
cat >>office.nix <<'NIX'
  office = {
    toolsLock = ./tools.lock.json;
    tools.claude.source = "upstream";
    catalog = [ "jq" "python" ];
    agent-desktop.enable = true;
    artifact-share = { enable = true; url = "https://example.invalid/reports"; };
    atlassian = { enable = true; jira = { site = "https://example.atlassian.net"; boards = [ 1 ]; }; };
    aws = { enable = true; emulator = true; sam = true; cdk = true; };
    baku.enable = true;
    browser.enable = true;
    chatgpt-apps = { enable = true; executorApp = true; opencodeMcp = true; };
    claude = { enable = true; provision = true; acceptLicense = true; };
    codex.enable = true;
    commit-hooks.enable = true;
    compose.enable = true;
    cron.git = { name = "Fixture"; email = "dev@example.invalid"; };
    jobs.fixture = { schedule = "daily"; command = "true"; };
    datadog.enable = true;
    design = { enable = true; executorApp = true; };
    desktop.enable = true;
    evals = { enable = true; web.enable = true; };
    executor = { enable = true; catalogApps = [ "whoop" ]; };
    fanout.enable = true;
    github = { enable = true; executorApp = true; };
    hex.enable = true;
    knowledge.enable = true;
    knowledge.maintenance = {
      enabled = true;
      models = { coordinator = "test/a"; investigator = "test/b"; writer = "test/c"; };
    };
    office.enable = true;
    opencode = {
      enable = true;
      integration.enable = true;
      server = { enable = true; passwordSecret = "server"; };
    };
    workspace.repos.fixture.description = "local fixture";
    scratch.enable = true;
    secret-scanning.enable = true;
    secrets.server.path = "/home/dev/server-password";
    secretStore.enable = true;
    shell.enable = true;
    skills.enable = true;
    typescript-lint.enable = true;
    warming.enable = true;
    workflows.enable = true;
    worktrees.enable = true;
  };
}
NIX
commit inventory
activate
no_removed_tools
jq -e --slurpfile releases /src/nix/policy/releases.json '
  [.tools[].provenance, .acquisitions[] | .. | objects | select(.source=="upstream-release") | .url] |
  length > 0 and all(.[]; . as $url | $releases[0] | has($url))
' "$MANIFEST"
test ! -e "$HOME/.nix-profile/bin/office-baku-render"
jq -e '[ .. | strings | select(test("download[.]blender[.]org|blender[.]exe";"i")) ] == []' "$MANIFEST"
jq -e '
  .machine.managing and .tools.jq and .tools.gitleaks and .tools.tsrs and .tools.baku and
  .tools.opencode.provenance.hash and .claude and .codex and .desktop and
  (.desktop.pages == ["atlassian","cron","github","knowledge","office","opencode","workflows"]) and
  (.services | keys == ["chatgpt-apps","desktop","evals-web","opencode"]) and
  (.compose.services | keys == ["design","executor","floci"]) and
  .workspace.references.floci and .workspace.repos.fixture and .jobPrograms.fixture and
  (.agent.plugins | contains(["office.core.chatgpt-apps","office.core.github","office.core.design","office.core.executor","office.core.workflows"])) and
  (.agent.skills | contains(["eval-run","hex","office-desktop","floci","typescript-lint"]))
' "$MANIFEST"
test "$(realpath "$(command -v python3)")" = "$(realpath "$(jq -er .tools.python.bins.python3 "$MANIFEST")")"
test -x "$HOME/office/.git/hooks/pre-commit"
test -s "$(jq -r .applied "$MANIFEST")/github/server.js"
test -f "$HOME/.local/state/office/machine.json"
pass "all public modules build and activate together"
if office policy check >./policy 2>&1; then fail "unscreened inventory passed"; fi
cat policy
cp policy /out/policy-check.txt
grep 'cargo-xwin dependency 1 .*anomalyco/rune' policy
grep 'baku dependency 1 .*anomalyco/baku' policy
grep 'opencode .*opencode-linux-x64' policy
grep -F "claude 2.1.331 (npm)" policy | grep "age, screened"
grep -F "codex 0.171.0 (nixpkgs)" policy | grep "signed-cache"
grep "Compose image executor: ghcr.io" policy
grep "Compose build doop: https://github.com/kgoedecke/doop" policy
grep "Git references/floci" policy
grep "Executor catalog whoop" policy | grep "managed by Executor"
grep "Executor app " policy | grep "managed by Executor"
if grep 'incomplete provenance' policy; then fail "missing pin"; fi
pass "integrated acquisition report includes nested dependencies and rejects unscreened paths"
