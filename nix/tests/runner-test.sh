#!/usr/bin/env bash
# Tests for run.sh and affected.sh against a recorder instead of Docker. Needs
# only Bash, Git and jq, so it runs on the host in seconds: nix/tests/runner-test.sh
set -euo pipefail
source=$(cd "$(dirname "$0")/../.." && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
pass() { echo "PASS: $*"; }
fail() { echo "FAIL: $*" >&2; exit 1; }
unset NIX_OFFICE_EXTRA NIX_OFFICE_OUT NIX_OFFICE_STORE NIX_OFFICE_PEER_STORE
export HOME=$tmp/home NIX_OFFICE_MIN_FREE_GB=0
export GIT_CONFIG_GLOBAL=/dev/null GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.invalid
export GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@example.invalid

"$source"/nix/bootstrap/seal.sh --check || fail "bootstrap fingerprints"
pass "bootstrap fingerprints match flake.nix, flake.lock and pins.json"

# The real file list with empty contents, plus the real harness.
repo=$tmp/repo
git init -q "$repo"
(cd "$source"; git ls-files -co --exclude-standard -z | while IFS= read -r -d '' f; do [[ ! -e $f ]] || printf '%s\0' "$f"; done) >"$tmp/files"
cd "$repo"
xargs -0 dirname -z <"$tmp/files" | sort -zu | xargs -0 mkdir -p
xargs -0 touch <"$tmp/files"
cp "$source"/nix/tests/{run,affected,stores,clean-stores}.sh "$source"/nix/tests/*.txt nix/tests/
chmod +x nix/tests/{run,clean-stores}.sh
git add -Af
git commit -qm base

plan() { nix/tests/run.sh --plan "$@" | cut -f2 | grep -vx prepare; }
sorted() { printf '%s\n' "$@" | sort; }
expect() {
  local file=$1
  shift
  mkdir -p "$(dirname "$file")"
  echo '# change' >>"$file"
  plan affected 2>"$tmp/why" | sort >"$tmp/actual"
  git add -Af; git reset -q --hard
  sorted "$@" | diff - "$tmp/actual" || { cat "$tmp/why"; fail "wrong selection for $file"; }
}
mapfile -t everything < <(echo eval; plan all)
mapfile -t nightly < <(plan nightly)

# shellcheck disable=SC2046 # scenario names never split
# Tiers: every scenario is in exactly one, and only the named one is manual.
sorted $(plan fast) $(plan slow 2>/dev/null) "${nightly[@]}" | diff - <(plan all | sort)
diff <(sorted bootstrap-stage) <(comm -13 <(plan all | sort) <(cd nix/tests/scenarios; printf '%s\n' *.sh | sed 's/\.sh$//' | sort))
[[ $(nix/tests/run.sh --plan bootstrap-stage | tail -1) == manual$'\t'bootstrap-stage* ]]
echo >nix/tests/scenarios/brand-new.sh
plan all | grep -qx brand-new
plan slow 2>/dev/null | grep -qx brand-new
[[ $(plan affected 2>/dev/null) == $'eval\nbrand-new' ]]
rm nix/tests/scenarios/brand-new.sh
pass "fast, slow and nightly add up to all; bootstrap-stage is the only manual one; a new scenario is slow and selected"

expect docs/nix/README.md eval
expect AGENTS.md eval
expect packages/evals/DESIGN.md eval
expect packages/evals/src/cli.ts eval evals
expect nix/tests/fast.txt eval runner
expect nix/helper/commands/apply.ts eval apply update-workspace cli
expect packages/fanout/plugin/index.ts eval agent-assets agent-runtime
expect nix/modules/typescript-lint/default.nix eval tools-lint foundation-diagnostics integration-all consumer-upgrade
expect nix/tests/fixtures/engine-docker.bash eval services-engine-guest lifecycle-reboot
expect nix/bootstrap/admin.sh eval bootstrap-build bootstrap-recorder bootstrap-seed
expect nix/tests/scenarios/bootstrap-stage.sh eval bootstrap-stage
for file in flake.lock flake.nix pnpm-lock.yaml sdk/index.ts nix/policy/releases.json nix/lib/tool.nix nix/tests/lib.sh \
  nix/tests/run.sh nix/tests/container/boot.sh nix/helper/lifecycle.ts nix/modules/core/default.nix nix/modules/invented/default.nix \
  nix/helper/invented.ts packages/invented/index.ts packages/invented.ts invented; do
  expect "$file" "${everything[@]}"
done
expect packages/knowledge/seed/knowledge/AGENTS.md eval agent-assets agent-runtime windows-desktop windows-desktop-api
git rm -q nix/tests/scenarios/cli.sh
plan affected >"$tmp/actual" 2>/dev/null
[[ $(wc -l <"$tmp/actual") == $((${#everything[@]} - 1)) ]]
git reset -q --hard
expect_nothing=$(plan affected 2>&1 >"$tmp/actual")
grep -q 'everything: no changes' <<<"$expect_nothing"
if nix/tests/run.sh --plan affected no-such-commit 2>/dev/null; then fail "accepted unknown base"; fi
pass "docs, packages, modules, helpers and fixtures select their scenarios; locks, harness, shared, unknown and removed paths select everything"

# Nightly checks follow the paths they guard.
for file in nix/modules/tools/recipes/uv/recipe.json nix/modules/tools/opencode-drive/package-lock.json \
  nix/helper/admission-stage.ts nix/helper/admission-packages.ts nix/policy/ledger.json; do
  echo '# change' >>"$file"
  plan affected 2>/dev/null >"$tmp/actual"
  git reset -q --hard
  for name in "${nightly[@]}"; do grep -qx "$name" "$tmp/actual" || fail "$file does not select $name"; done
done
pass "recipes, package locks, staging and screening select every nightly check"

# Table-driven checks over every tracked path.
die() { fail "$@"; }
mapfile -t all < <(plan all)
# shellcheck disable=SC2034 # read by affected.sh
manual=(bootstrap-stage)
is_manual() { [[ $1 == bootstrap-stage ]]; }
# shellcheck source=affected.sh
source nix/tests/affected.sh
declare -A chosen=()
broad=()
while IFS= read -r -d '' path; do
  case $path in nix/tests/scenarios/*.sh) continue ;; esac
  map "$path" 2>/dev/null
done <"$tmp/files"
if printf '%s\n' "${broad[@]}" | grep 'names no scenario'; then fail "stale rule"; fi
for name in "${all[@]}"; do [[ -v chosen[$name] ]] || fail "no affected rule reaches $name: add it to nix/tests/affected.sh"; done
pass "every rule names a real scenario and every scenario is reachable by a rule"

# Recorder: scenarios fail when listed in $FAIL and log when they start and stop.
mkdir "$tmp/bin"
cat >"$tmp/bin/docker" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
# A volume is a file in $VOLS holding "office.store|office.run|CreatedAt".
case "$1 ${2:-}" in
  "volume inspect")
    if [[ ${3:-} != -f ]]; then [[ -f $VOLS/$3 ]]; exit; fi
    IFS='|' read -r store run created <"$VOLS/$5"
    case $4 in *CreatedAt*) echo "$store|$run|$created" ;; *office.run*) echo "$run" ;; *) echo "$store" ;; esac ;;
  "volume create")
    for a in "$@"; do case $a in office.run=*) run=${a#office.run=} ;; esac; done
    echo "${!#}|$run|$(date -Iseconds)" >"$VOLS/${!#}" ;;
  "volume ls") ls "$VOLS" ;;
  "volume rm") rm "$VOLS/$3" ;;
  "ps -q"|"ps -aq") cat "$VOLS.users/${4#volume=}" 2>/dev/null || true ;;
  "container inspect") [[ -e $VOLS.held/$3 ]] ;;
  "info --format") echo 16 ;;
  "context inspect") echo tcp://fixture ;;
  "create "*) [[ ! -e $VOLS.held/$3 ]] || exit 1; echo guard ;;
  "run "*)
    name=${!#}
    for a in "$@"; do case $a in *:/out) out=${a%:/out} ;; --memory=*) shared=shared ;; esac; done
    echo "start $name ${shared:-alone}" >>"$REC/log"
    sleep "${PAUSE:-0}"
    echo "stop $name" >>"$REC/log"
    [[ " ${FAIL:-} " != *" $name "* ]] || { echo "deliberate failure"; exit 7; }
    if [[ $name == prepare ]]; then echo /boot >"$out/boot"; fi
    echo "PASS scenario $name" ;;
esac
SH
chmod +x "$tmp/bin/docker"
echo "MemAvailable: 9000000 kB" >"$tmp/plenty"
echo "MemAvailable: 4000000 kB" >"$tmp/tight"
export NIX_OFFICE_MEMINFO=$tmp/plenty
export PATH="$tmp/bin:$PATH" REC=$tmp/rec VOLS=$tmp/volumes NIX_OFFICE_STORE=nix-office-fake
record() {
  local status=0
  rm -rf "$REC" "$tmp/out" "$VOLS" "${tmp:?}/home"
  mkdir "$REC" "$VOLS"
  [[ -z ${EXISTING:-} ]] || echo "$EXISTING" >"$VOLS/nix-office-fake"
  NIX_OFFICE_OUT=$tmp/out nix/tests/run.sh "$@" >"$tmp/output" 2>&1 || status=$?
  echo "$status"
}
ran() { jq -r '.results[] | "\(.name) \(.status)"' "$tmp/out/runs.jsonl"; }

set_=(cli foundation windows-desktop workspace-git tools-lint)
[[ $(record "${set_[@]}") == 0 ]] || { cat "$tmp/output"; fail "clean run"; }
[[ $(ran | cut -d' ' -f1 | tr '\n' ' ') == "prepare ${set_[*]} " ]]
for jobs in 1 4; do
  status=$(FAIL="foundation workspace-git" record --jobs "$jobs" --keep-going "${set_[@]}")
  [[ $status == 1 ]] || fail "--keep-going --jobs $jobs exited $status"
  diff <(sorted 'prepare 0' 'cli 0' 'foundation 7' 'windows-desktop 0' 'workspace-git 7' 'tools-lint 0') <(ran | sort)
  grep -qx 'Failed: foundation workspace-git' "$tmp/output"
  if grep 'not run' "$tmp/output"; then fail "skipped a scenario"; fi
done
pass "--keep-going runs everything, names both failures and exits nonzero, serial and parallel"
[[ $(FAIL=foundation record "${set_[@]}") == 1 ]]
diff <(printf '%s\n' 'prepare 0' 'cli 0' 'foundation 7') <(ran)
[[ $(grep -c '^not run: ' "$tmp/output") == 3 ]]
[[ $(FAIL=prepare record --keep-going --jobs 4 "${set_[@]}") == 1 ]]
diff <(echo 'prepare 7') <(ran)
[[ $(grep -c '^not run: ' "$tmp/output") == 5 ]]
pass "the default stops at the first failure; a failed prepare stops even --keep-going"

pool=(cli foundation workspace-git tools-lint evals apply)
[[ $(PAUSE=0.3 record --jobs 4 --keep-going lifecycle-manager "${pool[@]}" windows-desktop brand-new) == 2 ]]
echo >nix/tests/scenarios/brand-new.sh
[[ $(PAUSE=0.3 record --jobs 4 --keep-going lifecycle-manager "${pool[@]}" windows-desktop brand-new) == 0 ]] || { cat "$tmp/output"; fail "pool"; }
awk '
  /^start/ { n++; if ($3 == "alone") { if (n > 1) exit 1; solo = 1 } else if (solo) exit 1; if (n > most) most = n }
  /^stop/ { n--; solo = 0 }
  END { if (most < 2 || most > 4) exit 1 }' "$REC/log" || { cat "$REC/log"; fail "overlap"; }
for name in lifecycle-manager windows-desktop brand-new; do grep -qx "start $name alone" "$REC/log"; done
[[ $(NIX_OFFICE_MEMINFO=$tmp/tight PAUSE=0.1 record --jobs 4 "${pool[@]}") == 0 ]]
awk '/^start/ { if (++n > 1) exit 1 } /^stop/ { n-- }' "$REC/log" || fail "overlap without memory"
for bad in 0 5 x; do if nix/tests/run.sh --jobs "$bad" --plan fast 2>/dev/null; then fail "accepted --jobs $bad"; fi; done
pass "at most four reviewed scenarios overlap; guests, store-wide and unknown scenarios run alone; low memory means one at a time"
store=$VOLS/nix-office-fake
[[ $(record --cold cli) == 0 && ! -e $store ]] || { cat "$tmp/output"; fail "kept a passing cold store"; }
grep -qx 'Removed cold store nix-office-fake' "$tmp/output"
[[ $(FAIL=cli record --cold cli) == 1 && -e $store ]] || fail "removed a failed cold store"
grep -q 'docker volume rm nix-office-fake$' "$tmp/output"
[[ $(record --cold --keep-store cli) == 0 && -e $store ]] || fail "--keep-store removed it"
[[ $(record cli) == 0 && -e $store && -s $HOME/.local/state/office/test-stores/nix-office-fake ]] || fail "removed or did not record a store without --cold"
old="nix-office-fake|earlier|2020-01-01T00:00:00Z"
[[ $(EXISTING=$old record cli) == 0 && -e $store ]] || fail "removed a warm store"
[[ $(EXISTING=$old record --cold cli) == 2 && -e $store ]] || fail "--cold removed an existing store"
pass "only a passing cold run removes the store it created"

rm -rf "$VOLS" "${tmp:?}/home"
mkdir -p "$VOLS" "$VOLS.users" "$VOLS.held" "$HOME/.local/state/office/test-stores"
past=2020-01-01T00:00:00Z
volume() { echo "$2" >"$VOLS/$1"; }
volume nix-office-unlabelled "||$past"
volume nix-office-norun "nix-office-norun||$past"
volume nix-office-wrong "nix-office-other|r|$past"
volume nix-office-used "nix-office-used|r|$past"
echo stopped >"$VOLS.users/nix-office-used"
volume nix-office-held "nix-office-held|r|$past"
touch "$VOLS.held/nix-office-held-run"
volume nix-office-new "nix-office-new|r|$(date -Iseconds)"
volume nix-office-recorded "nix-office-recorded|r|$past"
date +%s >"$HOME/.local/state/office/test-stores/nix-office-recorded"
volume nix-office-old "nix-office-old|r|$past"
before=$(ls "$VOLS")
nix/tests/clean-stores.sh >"$tmp/output"
[[ $(ls "$VOLS") == "$before" ]] || fail "listing deleted a volume"
[[ $(grep '^would delete' "$tmp/output" | cut -d' ' -f3) == nix-office-old ]] || { cat "$tmp/output"; fail "wrong list"; }
nix/tests/clean-stores.sh --days 10000 --delete >/dev/null
[[ $(ls "$VOLS") == "$before" ]] || fail "--days ignored"
nix/tests/clean-stores.sh --delete >"$tmp/output" 2>&1
[[ $(comm -23 <(echo "$before") <(ls "$VOLS")) == nix-office-old ]] || { cat "$tmp/output"; fail "wrong removal"; }
pass "the sweep removes only old, idle, labelled stores, and only with --delete"

printf '#!/usr/bin/env bash\necho header\necho "disk 0 0 %s 0%% /"\n' $((10 * 1048576)) >"$tmp/bin/df"
chmod +x "$tmp/bin/df"
unset NIX_OFFICE_MIN_FREE_GB
[[ $(record cli) == 2 && -z $(ls "$VOLS") ]] || fail "ran with little space"
grep -q '^Only 10 GB free .*clean-stores.sh' "$tmp/output" || { cat "$tmp/output"; fail "space message"; }
[[ $(NIX_OFFICE_MIN_FREE_GB=5 record cli) == 0 ]] || { cat "$tmp/output"; fail "override"; }
nix/tests/run.sh --plan cli >/dev/null 2>&1 || fail "--plan checked space"
pass "little free space refuses a run but not a plan"
