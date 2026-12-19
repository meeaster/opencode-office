# shellcheck shell=bash
# Sourced by run.sh. Compare the staged snapshot (including new files) with
# a commit. Treat both halves of a rename as changes.
affected() {
  local base file name broad=false list
  base=$(git rev-parse --verify --end-of-options "$1^{commit}") || die "Unknown base: $1"
  list=$(mktemp)
  if ! git diff --no-renames --name-only -z "$base" -- >"$list" ||
     ! git ls-files -o --exclude-standard -z >>"$list"; then
    rm -f "$list"
    die "Cannot determine changed inputs"
  fi
  declare -A chosen=()
  while IFS= read -r -d '' file; do
    printf 'changed: %q\n' "$file" >&2
    case $file in
      nix/tests/scenarios/tools-compat-machine.sh|nix/tests/scenarios/tools-compat-map.sh)
        chosen[tools-compat-machine]=1
        chosen[tools-compat-map]=1
        chosen[tools-compat-full]=1 ;;
      nix/tests/scenarios/*.sh)
        name=${file##*/}
        if [[ $name =~ ^[a-zA-Z0-9_-]+\.sh$ && -f $file && $file == "nix/tests/scenarios/$name" ]]; then
          chosen[${name%.sh}]=1
        else broad=true; fi ;;
      nix/tests/fixtures/lifecycle-guest.sh) chosen[lifecycle-manager]=1 ;;
      nix/tests/fixtures/update-guest.sh) chosen[update-manager]=1 ;;
      nix/tests/fixtures/lifecycle-vm.nix|nix/tests/fixtures/lifecycle-init.sh|nix/tests/fixtures/lifecycle-caller/*)
        chosen[lifecycle-manager]=1; chosen[update-manager]=1 ;;
      nix/helper/commands/workspace.ts|nix/helper/commands/seeds.ts)
        for name in nix/tests/scenarios/workspace-*.sh; do chosen[${name##*/}]=1; done
        chosen[integration-all]=1 ;;
      nix/helper/commands/apply.ts) chosen[apply]=1 ;;
      nix/helper/commands/update.ts|nix/helper/update-source.ts|nix/helper/update-workspace.ts)
        chosen[apply]=1
        for name in nix/tests/scenarios/update-*.sh; do chosen[${name##*/}]=1; done
        chosen[integration-all]=1; chosen[native-examples]=1; chosen[native-releases]=1 ;;
      *) broad=true ;;
    esac
  done <"$list"
  rm -f "$list"
  selected=(eval)
  if $broad || (( ! ${#chosen[@]} )); then
    echo "affected: shared, unknown or empty diff; selecting eval + all" >&2
    selected+=(nix/tests/scenarios/*.sh)
  else
    for file in nix/tests/scenarios/*.sh; do
      name=${file##*/}
      if [[ -v chosen[$name] || -v chosen[${name%.sh}] ]]; then selected+=("$file"); fi
    done
  fi
}
