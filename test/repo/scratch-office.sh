#!/usr/bin/env bash
# Run with bash test/repo/scratch-office.sh. No daemon, package manager or Bun runtime.
set -euo pipefail
cd -- "$(dirname -- "$0")/../.."
fixture=$(mktemp -d "${TMPDIR:-/tmp}/scratch-test.XXXXXXXX")
trap 'rm -rf -- "$fixture"' EXIT
mkdir -p "$fixture"/{tools,run,tmp,home/.opencode/bin,repo/{bin,src,node_modules,template/office}}
cp bin/scratch-office "$fixture/repo/bin/"
cp template/office/{office.ts,package.json} "$fixture/repo/template/office/"
cd "$fixture"

cat > tools/docker <<'MOCK'
#!/bin/bash
set -eu
[[ $DOCKER_HOST == unix://*/run/absent ]]
case "$*" in
  "volume ls --format "*)
    echo "volume personal"
    if [[ -f $XDG_RUNTIME_DIR/volume ]]; then echo "volume $(cat "$XDG_RUNTIME_DIR/volume")"; fi ;;
  "volume ls --filter "*)
    if [[ -f $XDG_RUNTIME_DIR/volume ]]; then cat "$XDG_RUNTIME_DIR/volume"; fi ;;
  "volume rm -- "*)
    [[ $4 == "$(cat "$XDG_RUNTIME_DIR/volume")" && $4 != personal ]]
    rm "$XDG_RUNTIME_DIR/volume" ;;
  *" ls "*) ;;
  *) exit 98 ;;
esac
MOCK
cat > tools/systemctl <<'MOCK'
#!/bin/bash
[[ $DBUS_SESSION_BUS_ADDRESS == unix:path=*/run/absent && $* == "--user list-unit"* ]]
MOCK
cat > tools/bun <<'MOCK'
#!/bin/bash
set -eu
[[ $PWD == "$HOME/../core" || $PWD == "${HOME%/*}/core" ]]
[[ $(git status --porcelain) == "" && $(cat src/build.ts) == dirty && -f src/new.ts && ! -e src/deleted.ts ]]
[[ ! -e src/ignored.ts && -z ${NODE_OPTIONS-}${GIT_DIR-}${OFFICE_DIR-}${OPENCODE_CONFIG-}${SOPS_AGE_KEY-} ]]
[[ $XDG_STATE_HOME == "$HOME/.local/state" && $BUN_INSTALL_CACHE_DIR == "$HOME/"* && $pnpm_config_store_dir == "$HOME/"* ]]
[[ $GIT_CONFIG_GLOBAL == "$HOME/.gitconfig" && $DOCKER_CONFIG == "$HOME/.docker" && $MISE_DATA_DIR == "$HOME/"* ]]
[[ $(command -v sops) == "${HOME%/*}/tools/sops" ]]
case "${!#}" in
  src/build.ts)
    mkdir target
    cp "$XDG_RUNTIME_DIR/launcher" target/office ;;
  bin/scratch-office-mise.ts) touch "$HOME/mise-ready" ;;
  *) exit 2 ;;
esac
MOCK
cat > home/.opencode/bin/opencode <<'MOCK'
#!/bin/bash
set -eu
[[ $HOME == */office-scratch.????/home ]]
case "$*" in
  "service set port $OPENCODE_PORT") ;;
  "service get password") echo scratch-password ;;
  *) exit 1 ;;
esac
MOCK
cat > run/launcher <<'MOCK'
#!/bin/bash
set -eu
run=${HOME%/*}
root=$run/office
name=s${run##*.}
[[ $0 == "$HOME/.local/bin/office" && -f $HOME/mise-ready ]]
echo "$1" >> "$XDG_RUNTIME_DIR/log"
case "$*" in
  "init $root --name $name")
    mkdir "$root"
    for file in package.json office.ts; do
      sed "s/__OFFICE__/$name/g" "$run/core/template/office/$file" > "$root/$file"
    done ;;
  "install --resolve --install-deps --office $root")
    [[ ! -e $run/core/node_modules ]]
    git -C "$run/core" rev-parse HEAD > pnpm-lock.yaml
    grep -Fq "git+file://$run/core#$(cat pnpm-lock.yaml)" package.json
    grep -Fq "name: \"$name\", state: \"../state\"" office.ts
    port=$(sed -nE 's/.*Office.Executor\(\{ port: ([0-9]+) \}\).*/\1/p' office.ts)
    [[ -n $port && $port != "$OPENCODE_PORT" ]]
    grep -Fq "http://127.0.0.1:$OPENCODE_PORT\"" office.ts ;;
  "pin --office $root") test -s pnpm-lock.yaml; touch office.lock ;;
  "setup --office $root --manage-machine --generate-age-key")
    [[ $EXECUTOR_OWNER_EMAIL == scratch@example.com ]]
    test -e office.lock
    grep -Fxq 'OPENCODE_PASSWORD=scratch-password' "$run/state/secrets.env"
    echo "office-${name}_executor-data" > "$XDG_RUNTIME_DIR/volume"
    mkdir -p "$OFFICE_MACHINE_DIR" "$XDG_STATE_HOME/office/applied"
    echo "{\"office\":{\"dir\":\"$root\",\"name\":\"$name\"}}" > "$OFFICE_MACHINE_RECORD"
    key=$(printf %s "$root" | sha256sum | cut -d' ' -f1)
    echo "{\"root\":\"$root\",\"identity\":{\"name\":\"$name\"},\"office\":{\"state\":\"$run/state\"}}" > "$XDG_STATE_HOME/office/applied/$key.json" ;;
  "down --office $root")
    grep -Fq throw "$root/office.ts"
    test ! -e "$XDG_RUNTIME_DIR/fail" ;;
  "sync --release-machine --office $root") rm -f "$OFFICE_MACHINE_RECORD" ;;
  *) exit 3 ;;
esac
MOCK
chmod +x tools/* home/.opencode/bin/opencode run/launcher
for tool in jq pnpm node sfw sops age age-keygen; do ln -s /bin/false "tools/$tool"; done
env -i HOME="$fixture/home" PATH="$fixture/tools:/usr/bin:/bin" TMPDIR="$fixture/tmp" \
  XDG_RUNTIME_DIR="$fixture/run" DOCKER_HOST="unix://$fixture/run/absent" DBUS_SESSION_BUS_ADDRESS="unix:path=$fixture/run/absent" \
  GIT_CONFIG_NOSYSTEM=1 GIT_ALLOW_PROTOCOL=file bash -eu -o pipefail <<'CHECK'
git -C repo init -qb main
echo src/ignored.ts > repo/.gitignore
touch repo/src/{deleted,build}.ts
git -C repo add .
git -C repo -c user.name=Test -c user.email=test@example.invalid commit -qm original
rm repo/src/deleted.ts
echo dirty > repo/src/build.ts
touch repo/src/{ignored,new}.ts
git -C repo status --porcelain > before

export GIT_DIR=$HOME/wrong OFFICE_DIR=$HOME/office NODE_OPTIONS=bad SOPS_AGE_KEY=bad OPENCODE_CONFIG=bad
export pnpm_config_store_dir=$HOME/store BUN_INSTALL_CACHE_DIR=$HOME/cache
mkdir -p tmp/nested
echo '{"office":{"format":1}}' > tmp/package.json
if TMPDIR=$TMPDIR/nested repo/bin/scratch-office up >output 2>&1; then exit 1; fi
grep -q 'inside an office' output
rm tmp/package.json
repo/bin/scratch-office up >output
dir=$(echo "$TMPDIR"/office-scratch.*)
[[ -d $dir && $(cat run/log) == $'init\ninstall\npin\nsetup' ]]
(
  # shellcheck source=/dev/null
  source "$dir/env.sh"
  [[ $(command -v office) == "$dir/home/.local/bin/office" && $PWD == "$dir/office" ]]
  [[ -z ${GIT_DIR-}${OFFICE_DIR-} && -z ${EXECUTOR_PORT-} ]]
)
echo 'throw new Error("broken")' > "$dir/office/office.ts"
cp "$dir/env.sh" good
echo 'touch "$XDG_RUNTIME_DIR/sourced"' >> "$dir/env.sh"
if repo/bin/scratch-office down "$dir" >output 2>&1; then exit 1; fi
grep -q 'environment changed' output
[[ ! -e run/sourced ]]
cp good "$dir/env.sh"
record=$(echo "$dir"/home/.local/state/office/applied/*.json)
cp "$record" good
sed -i 's|/state"|/foreign"|' "$record"
if repo/bin/scratch-office down "$dir" >output 2>&1; then exit 1; fi
grep -q 'wrong scratch ownership' output
[[ $(tail -1 run/log) == setup ]]
cp good "$record"
touch run/fail
if repo/bin/scratch-office down "$dir" >output; then exit 1; fi
[[ -d $dir && -f run/volume && $(tail -2 run/log) == $'down\nsync' ]]
rm run/fail
repo/bin/scratch-office down "$dir" >output
grep -Fxq 'left over: none' output
grep -Fxq 'personal office: unchanged' output
[[ ! -e $dir && ! -e run/volume && $(tail -2 run/log) == $'down\nsync' ]]
unset GIT_DIR
git -C repo status --porcelain | cmp before -
echo 'Scratch harness mock checks passed'
CHECK
