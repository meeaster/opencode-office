#!/usr/bin/env bash
# Run with bash test/repo/typed-bootstrap.sh from an Office-screened shell.
set -euo pipefail
cd "$(dirname "$0")/../.."
root=$PWD
wrapper=$(dirname "$(command -v pnpm)")
sfw=$(dirname "$wrapper")
mise=${MISE_DATA_DIR:-$HOME/.local/share/mise}
version=$(sed -n 's/.*"packageManager": "pnpm@\([^"]*\)".*/\1/p' template/office/package.json)
if [[ ! -x $sfw/sfw || ! -x $mise/installs/pnpm/$version/pnpm || -z $version ]]; then
  echo "Requires the Office Socket Firewall wrapper and mise-installed pnpm $version" >&2
  exit 1
fi
fixture=$(mktemp -d /tmp/opencode/typed-bootstrap.XXXXXXXX)
trap 'rm -rf -- "$fixture"' EXIT
mkdir -m 700 "$fixture"/{home,tmp,run,core}
env -i HOME="$fixture/home" TMPDIR="$fixture/tmp" XDG_RUNTIME_DIR="$fixture/run" \
  PATH="$wrapper:$sfw:$mise/installs/pnpm/$version:$mise/installs/node/latest/bin:$(dirname "$(realpath "$(command -v bun)")"):/usr/bin:/bin" \
  GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0 GIT_OPTIONAL_LOCKS=0 \
  DOCKER_HOST="unix://$fixture/run/docker.sock" DBUS_SESSION_BUS_ADDRESS="unix:path=$fixture/run/bus" \
  GIT_ALLOW_PROTOCOL=file timeout -k 10s 180s bash -eu -o pipefail -s -- "$root" "$fixture" <<'CHECK'
root=$1
fixture=$2
git ls-files -co --exclude-standard -z -- LICENSE README.md compose.yaml package.json sdk src packages template |
  while IFS= read -r -d '' file; do
    if [[ -f $file ]]; then printf '%s\0' "$file"; fi
  done | xargs -0 cp --parents -t "$fixture/core"
cd "$fixture/core"
git init -q -b main
git add -f .
git -c user.name=Fixture -c user.email=fixture@example.invalid commit -qm collection --no-gpg-sign
revision=$(git rev-parse HEAD)
printf '/node_modules\n/target\n' >> .git/info/exclude
ln -s "$root/node_modules" node_modules
bun src/build.ts
office=$PWD/target/office
unlink node_modules
cd "$fixture"
"$office" --version
"$office" init project
cd project
bun --no-install -e '
  const file = Bun.file("package.json");
  const project = await file.json();
  project.dependencies["@office/core"] = process.argv[1];
  await Bun.write(file, JSON.stringify(project, null, 2) + "\n");
' "git+file://$fixture/core#$revision"
cp package.json ../manifest
"$office" install --resolve --office .
cmp package.json ../manifest
grep -Fq "$revision" pnpm-lock.yaml
cp pnpm-lock.yaml ../lock
rm -rf node_modules test/plugin-host/node_modules
"$office" install --office .
cmp package.json ../manifest
cmp pnpm-lock.yaml ../lock
cmp node_modules/@office/core/package.json ../core/package.json
"$office" typecheck
echo 'Starter typecheck passed'

"$office" pin
test -s office.lock
test ! -e "$HOME/.local/share/office/host-tools/bin/mise"

# Plan validates requirements against the exact registry shipped by the starter's mise.
read -r version digest < <(sed -n 's/^  mise: { version: "\([^"]*\)", digest: "sha256:\([^"]*\)".*/\1 \2/p' ../core/src/versions.ts)
bin=$HOME/.local/share/office/host-tools/bin
mkdir -p "$bin"
curl -qfsSL --connect-timeout 10 --max-time 40 --max-redirs 3 "https://github.com/jdx/mise/releases/download/v$version/mise-v$version-linux-x64" -o "$bin/mise"
echo "$digest  $bin/mise" | sha256sum -c -
chmod 700 "$bin/mise"
"$office" references --help | tee ../help
grep -Fq 'Show desired references' ../help
"$office" plan | tee ../plan
grep -Fq Standard.tools ../plan
grep -Fq '  browser ·' ../plan
grep -Fxq "Launcher: $revision" ../plan
grep -Fxq "Core: $revision" ../plan
test ! -e .office/runtime/synced.json

printf 'echo ran >> probe.log\nexit 37\n' > probe.sh
sed -i 's/Standard({ /Standard({ cron: { jobs: { probe: { schedule: "@daily", script: "probe.sh" } } }, /' office.ts
"$office" sync --packages
"$office" settings get cron | tee ../cron.json
grep -Fq '@daily' ../cron.json
grep -Fq '"phase":"complete"' .office/runtime/synced.json

delivery() {
  tar --sort=name --mtime=@0 -cf - .office/packages .opencode/plugins .office/runtime/plugins \
    .office/runtime/settings.json .office/runtime/tools.json .office/mise office.lock | sha256sum
}
delivery > ../first
"$office" sync --packages
delivery | cmp ../first -
cp .office/runtime/synced.json ../synced
cp "$HOME"/.local/state/office/applied/*.json ../applied

unchanged() {
  delivery | cmp ../first -
  cmp ../synced .office/runtime/synced.json
  cmp ../applied "$HOME"/.local/state/office/applied/*.json
  "$office" settings get cron | cmp ../cron.json -
}

sed -i -e 's/@daily/@weekly/' -e '/yield\* Browser();/d' office.ts
"$office" plan > ../edited
grep -Fq Standard.tools ../edited
if grep -Fq '  browser ·' ../edited; then exit 1; fi
grep -Fq '@weekly' .office/runtime/desired.json
unchanged

printf 'throw new Error("fixture evaluation failure");\n' > office.ts
status=0
"$office" sync --packages || status=$?
test "$status" = 1
grep -Fq '"ok":false' .office/runtime/desired.json
unchanged

status=0
"$office" --office . applied cron run office.probe || status=$?
test "$status" = 37
test "$(cat probe.log)" = ran
rm -rf node_modules test/plugin-host/node_modules
unchanged
echo 'Verified applied delivery, job exit 37 and standalone settings'
CHECK
