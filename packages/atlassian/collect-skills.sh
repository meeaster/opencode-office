#!/usr/bin/env bash
set -euo pipefail

stage=$(mktemp -d "$OFFICE_PACKAGE_DATA/twg.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
mkdir "$stage/home" "$stage/skills"
cd "$stage"
# Even --local writes the actual skills under HOME and links them into the project.
env -i HOME="$stage/home" PATH="$PATH" "$OFFICE_TOOL" skills install --local --yes --agent opencode
for id in twg twg-jira twg-confluence; do
  if [[ ! -s .agents/skills/$id/SKILL.md ]]; then
    echo "twg did not install $id/SKILL.md" >&2
    exit 1
  fi
  cp -RL ".agents/skills/$id" "skills/$id"
done

if [[ -d $OFFICE_PACKAGE_DATA/skills ]]; then
  mv "$OFFICE_PACKAGE_DATA/skills" previous
fi
mv skills "$OFFICE_PACKAGE_DATA/skills"
