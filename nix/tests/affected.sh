# shellcheck shell=bash
# Sourced by run.sh and runner-test.sh. Compare the staged snapshot (including
# new files) with a commit. Treat both halves of a rename as changes.
#
# A rule names every scenario that exercises a path. Leave a path unmapped
# rather than guess: unmapped paths select everything.

# add WHY NAME|GLOB...: globs cover every scenario in `all`; only an exact name
# reaches a manual one.
add() {
  local why=$1 pattern name found
  shift
  for pattern in "$@"; do
    found=false
    for name in "${all[@]}" "${manual[@]}"; do
      if [[ $name == "$pattern" ]] || { [[ $name == $pattern ]] && ! is_manual "$name"; }; then
        found=true
        [[ -v chosen[$name] ]] || chosen[$name]="$file ($why)"
      fi
    done
    $found || everything "rule for $why names no scenario $pattern"
  done
}
everything() { broad+=("$file ($1)"); }

# Scenarios for nix/modules/NAME and packages/NAME. Returns 1 for shared or
# unknown names.
area() {
  case $1 in
    agent-desktop) add "$1" windows-browser update-migration tools-selection ;;
    artifact-share) add "$1" agent-assets agent-runtime ;;
    atlassian) add "$1" services-tools services-providers agent-skills windows-desktop-api admission-cli ;;
    aws) add "$1" services-tools services-providers 'admission-*' 'tools-catalog*' update-lock update-aws update-combined ;;
    baku) add "$1" windows-baku windows-desktop admission-amd admission-selected admission-evaluation agent-skills update-migration ;;
    browser) add "$1" windows-browser admission-tool-age admission-selected admission-boundaries update-migration ;;
    chatgpt-apps) add "$1" services-tools ;;
    claude) add "$1" agent-claude agent-skills foundation-runtime admission-boundaries admission-controls \
      tools-selection tools-upstream update-input native-releases ;;
    codex) add "$1" agent-skills admission-boundaries tools-selection tools-upstream native-releases ;;
    commit-hooks|secret-scanning) add "$1" tools-hooks workspace-hooks ;;
    compose) add "$1" 'services-*' native-startup bootstrap-seed cli ;;
    cron) add "$1" 'lifecycle-*' native-startup update-manager windows-desktop-api ;;
    datadog|design) add "$1" services-tools services-providers ;;
    desktop) add "$1" windows-desktop windows-desktop-api admission-evaluation ;;
    evals) add "$1" evals ;;
    executor) add "$1" services-compose services-engine-guest services-plugins services-tools services-providers admission-controls cli ;;
    fanout) add "$1" agent-assets agent-runtime ;;
    github) add "$1" services-tools services-plugins windows-desktop-api ;;
    hex) add "$1" windows-browser admission-boundaries admission-controls ;;
    knowledge) add "$1" agent-assets agent-runtime windows-desktop windows-desktop-api ;;
    office) add "$1" agent-assets agent-runtime windows-desktop windows-desktop-api ;;
    references|repos) add "$1" 'workspace-*' agent-assets agent-runtime lifecycle-jobs admission-boundaries admission-controls cli ;;
    scratch) add "$1" agent-image agent-runtime admission-selected ;;
    secrets) add "$1" 'services-*' foundation-runtime ;;
    seeds) add "$1" 'workspace-*' evals agent-assets agent-image tools-hooks tools-shell ;;
    shell) add "$1" tools-shell admission-controls admission-selected ;;
    skills) add "$1" agent-skills agent-image agent-runtime ;;
    typescript-lint) add "$1" tools-lint ;;
    update) add "$1" 'update-*' 'native-*' apply lifecycle-held ;;
    warming) add "$1" agent-assets agent-runtime desktop-plugins ;;
    windows) add "$1" windows desktop-plugins native-startup cli ;;
    workflows) add "$1" agent-runtime windows-desktop-api ;;
    worktrees) add "$1" agent-assets agent-runtime workspace-git ;;
    *) return 1 ;;
  esac
}

# Map one changed path. Order matters: the first match wins.
map() {
  local name
  file=$1
  # Only at a package's top level: deeper ones ship as seeds and skills.
  if [[ $file =~ ^packages/[^/]+/(AGENTS|ARCHITECTURE|DESIGN|DOMAIN)\.md$ ]]; then return; fi
  case $file in
    # Prose, and the TypeScript edition: no Nix build input reads these.
    docs/*|AGENTS.md|INSTALL.md|LICENSE|README.md|VISION.md|nix/AGENTS.md|nix/tests/AGENTS.md|packages/AGENTS.md) ;;
    .github/*|bin/*|examples/*|install.sh|src/*|template/*) ;;
    mise.toml) add "project tool versions" 'tools-compat-*' ;;

    nix/tests/fast.txt|nix/tests/nightly.txt|nix/tests/runner-test.sh) add "test tiers" runner ;;
    nix/tests/scenarios/tools-catalog-eval.sh) add scenario tools-catalog-eval tools-catalog ;;
    nix/tests/scenarios/tools-compat-map.sh) add scenario tools-compat-map tools-compat-full ;;
    nix/tests/scenarios/tools-compat-machine.bash) add "scenario part" tools-compat-full ;;
    nix/tests/scenarios/services-engine.bash) add "scenario part" services-engine-guest ;;
    nix/tests/scenarios/*.sh)
      name=${file##*/}
      if [[ $name =~ ^[a-zA-Z0-9_-]+\.sh$ && -f $file && $file == "nix/tests/scenarios/$name" ]]; then
        add scenario "${name%.sh}"
      else everything "removed or misnamed scenario"; fi ;;
    nix/tests/fixtures/lifecycle-guest.sh) add fixture lifecycle-manager ;;
    nix/tests/fixtures/update-guest.sh) add fixture update-manager ;;
    nix/tests/fixtures/lifecycle-vm.nix|nix/tests/fixtures/lifecycle-init.sh|nix/tests/fixtures/lifecycle-caller/*)
      add fixture lifecycle-manager update-manager ;;
    nix/tests/fixtures/lifecycle-office.nix) add fixture lifecycle-manager lifecycle-jobs update-manager ;;
    nix/tests/fixtures/engine-image.json) add fixture services-engine-guest services-compose ;;
    nix/tests/fixtures/engine-*) add fixture services-engine-guest lifecycle-reboot ;;
    nix/tests/fixtures/desktop-*) add fixture windows-desktop-api ;;
    nix/tests/fixtures/providers.nix) add fixture foundation-diagnostics ;;
    nix/tests/fixtures/update-forge.mjs) add fixture update-input ;;
    nix/tests/fixtures/agent-probe/*) add fixture agent-runtime ;;
    nix/tests/fixtures/wrangler/*) add fixture update-wrangler update-combined ;;
    nix/tests/fixtures/previous-release.json) add fixture consumer-upgrade ;;
    nix/tests/fixtures/admission/amd.mjs) add fixture admission-amd ;;
    nix/tests/fixtures/admission/aws.mjs) add fixture admission-aws ;;
    nix/tests/fixtures/admission/controls.ts) add fixture admission-controls ;;
    nix/tests/fixtures/admission/github.mjs) add fixture admission-amd admission-controls admission-tool-age update-automatic update-input ;;
    nix/tests/fixtures/admission/publication.mjs|nix/tests/fixtures/admission/ghcr.mjs) add fixture admission-publication ;;
    nix/tests/*) everything "shared harness" ;;

    nix/helper/commands/repos.ts|nix/helper/commands/references.ts) add "workspace helper" 'workspace-*' \
      integration-all lifecycle-jobs admission-boundaries admission-controls cli ;;
    nix/helper/commands/seeds.ts) add "seed helper" 'workspace-*' integration-all evals agent-assets tools-hooks ;;
    nix/helper/commands/apply.ts) add "apply helper" apply update-workspace cli ;;
    nix/helper/commands/up.ts) add "up helper" up-detach; everything "up helper" ;;
    nix/helper/commands/update.ts|nix/helper/update-*.ts) add updater 'update-*' 'native-*' apply lifecycle-held \
      admission-tool-age integration-all consumer-upgrade ;;
    nix/helper/commands/status.ts) add "status helper" 'update-*' 'foundation*' 'services-*' 'lifecycle-*' \
      'windows*' agent-runtime agent-reload admission-selected helper-ui native-startup consumer-upgrade ;;
    nix/helper/commands/compose.ts) add "Compose helper" 'services-*' native-startup admission-controls admission-publication ;;
    nix/helper/commands/apps.ts) add "Executor helper" 'services-*' admission-controls ;;
    nix/helper/commands/secrets.ts) add "secrets helper" 'services-*' consumer-upgrade ;;
    nix/helper/commands/windows.ts|nix/helper/windows-*.ts|nix/helper/desktop-plugins.ts|nix/helper/sync-tree.ts)
      add "Windows helper" 'windows*' desktop-plugins native-startup agent-assets cli ;;
    nix/helper/ui.ts) add "helper output" helper-ui cli apply lifecycle-held 'update-*' ;;
    nix/helper/commands/policy.ts|nix/helper/admission-*.ts|nix/helper/aws/*) add "admission and screening" \
      'admission-*' 'update-*' 'native-*' 'services-*' 'tools-*' apply agent-claude integration-all \
      lifecycle-manager workspace-git consumer-upgrade ;;

    nix/modules/tools/recipes/*) add "tool recipe" 'tools-*' 'native-*' 'update-*' 'admission-*' \
      agent-claude agent-runtime foundation-runtime integration-all consumer-upgrade ;;
    nix/modules/tools/*|nix/pkgs/rust-windows.nix) add "tool catalog and package locks" 'tools-*' 'native-*' 'update-*' \
      'admission-*' 'windows*' 'services-*' agent-claude agent-skills agent-assets foundation foundation-diagnostics \
      integration-all consumer-upgrade ;;
    nix/bootstrap/*)
      echo "note: $file also needs nix/bootstrap/test-container" >&2
      add bootstrap 'bootstrap-*' ;;
    nix/examples/personal/*) add "personal example" native-examples admission-selected ;;
    nix/presets/ai-dev.nix) add preset foundation-runtime foundation-distribution native-examples ;;
    nix/presets/cloud-bot.nix) add preset agent-image admission-selected ;;
    nix/presets/notes.nix) add preset 'foundation*' admission-selected native-examples ;;
    nix/modules/*/*)
      name=${file#nix/modules/}
      name=${name%%/*}
      if [[ $file == nix/modules/desktop/runtime.nix || $file == nix/modules/desktop/runtime/* ]]; then add "bridge dependencies" services-tools; fi
      # Every profile imports every module, so also evaluate and build them together.
      if area "$name"; then add "module $name" foundation-diagnostics integration-all consumer-upgrade
      else everything "shared or unknown module"; fi ;;

    packages/evals/*) add "package evals" evals ;;
    packages/*/*)
      name=${file#packages/}
      name=${name%%/*}
      if [[ $file == "packages/$name/test/"* ]]; then return; fi
      if area "$name"; then
        if [[ -d packages/$name/plugin ]]; then add "bundled plugin $name" agent-assets; fi
      else everything "shared or unknown package"; fi ;;
    *) everything "lock, shared or unmapped path" ;;
  esac
}

affected() {
  local base file name list
  local -a broad=()
  declare -A chosen=()
  base=$(git rev-parse --verify --end-of-options "$1^{commit}") || die "Unknown base: $1"
  list=$(mktemp)
  if ! git diff --no-renames --name-only -z "$base" -- >"$list" ||
     ! git ls-files -o --exclude-standard -z >>"$list"; then
    rm -f "$list"
    die "Cannot determine changed inputs"
  fi
  while IFS= read -r -d '' file; do
    printf 'changed: %q\n' "$file" >&2
    map "$file"
  done <"$list"
  if [[ ! -s $list ]]; then file="no changes" everything "empty diff"; fi
  rm -f "$list"
  selected=(eval)
  if ((${#broad[@]})); then
    printf 'everything: %s\n' "${broad[@]}" >&2
    selected+=("${all[@]}")
  else
    echo "selected: eval (always)" >&2
    for name in "${all[@]}" "${manual[@]}"; do
      if [[ -v chosen[$name] ]]; then
        printf 'selected: %s because of %s\n' "$name" "${chosen[$name]}" >&2
        selected+=("$name")
      fi
    done
  fi
}
