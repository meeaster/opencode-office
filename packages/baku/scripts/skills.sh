#!/usr/bin/env bash
set -euo pipefail

fail() { echo "Baku: $*" >&2; exit 1; }

release=$("$HOME/.local/bin/ba" --version)
[[ $release =~ ^ba\ ([0-9]+\.[0-9]+\.[0-9]+)([[:space:]]|$) ]] || fail "Expected a stable ba version, got $release"
version=${BASH_REMATCH[1]}
root=${XDG_DATA_HOME:-$HOME/.local/share}/baku
base=$root/current/skills/baku/SKILL.md
[[ -s $base && $base -ef $root/versions/$version/skills/baku/SKILL.md ]] ||
  fail "Missing or mismatched baku skill for $version in $root/current"

data=.office/data/baku
pack=$data/style-pack
ready() {
  [[ -s $1/SKILL.md && -s $1/references/anatomy.md && -f $1/.version && $(<"$1/.version") == "$version" ]]
}

if ! ready "$pack"; then
  [[ $1 == install ]] || fail "Missing or mismatched style-pack for $version; run office up"
  mkdir -p "$data"
  stage=$(mktemp -d "$data/.style-pack.XXXXXXXX")
  trap 'rm -rf -- "$stage"' EXIT
  curl -fsSL "https://codeload.github.com/anomalyco/baku/tar.gz/refs/tags/v$version" |
    tar -xzf - -C "$stage" --strip-components=3 "baku-$version/.opencode/skills/style-pack/"
  next=$stage/style-pack
  echo "$version" > "$next/.version"
  ready "$next" || fail "Incomplete style-pack in v$version"
  if [[ -d $pack ]]; then mv "$pack" "$stage/previous"; fi
  mv "$next" "$pack"
fi
echo "Baku $version: baku and style-pack skills"
