# Read only. A missing directory is prunable; an existing checkout must
# be both clean and merged into the remote's default branch.
set -euo pipefail
export GIT_OPTIONAL_LOCKS=0 GIT_TERMINAL_PROMPT=0
cd "$1"
if [[ -e .git ]] && ! git check-ignore -q --no-index -- worktrees/checkout/file; then
  echo "worktrees/ is not ignored; add /worktrees/ to .gitignore" >&2
fi
declare -A seen=()
for repo in repos/*; do
  [[ -e "$repo/.git" ]] || continue
  common=$(git -C "$repo" rev-parse --path-format=absolute --git-common-dir) || continue
  [[ ! -v "seen[$common]" ]] || continue
  seen[$common]=1
  base=$(git -C "$repo" symbolic-ref --quiet refs/remotes/origin/HEAD) || base=
  branch= path= locked= prunable= main=yes
  while IFS= read -r -d "" field; do
    case "$field" in
      "worktree "*) path=${field#worktree } ;;
      "branch "*) branch=${field#branch } ;;
      locked*) locked=yes ;;
      prunable*) prunable=yes ;;
      "")
        if [[ ! $main && -n $path && $path != "$PWD/repos/"* && ! $locked ]]; then
          if [[ $prunable ]]; then
            if [[ -e "$path" ]]; then
              printf 'Inspect unusable worktree %q\n' "$path" >&2
            else
              printf 'Missing %q; inspect git -C %q worktree prune --dry-run\n' "$path" "$repo" >&2
            fi
          elif [[ $branch && $base ]] &&
              git -C "$repo" merge-base --is-ancestor "$branch" "$base" &&
              status=$(git -C "$path" status --porcelain) && [[ -z $status ]]; then
            printf 'Merged into %q; inspect git -C %q worktree remove %q\n' "$base" "$repo" "$path" >&2
          fi
        fi
        branch= path= locked= prunable= main=
        ;;
    esac
  done < <(git -C "$repo" worktree list --porcelain -z)
done
