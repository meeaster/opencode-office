#!/usr/bin/env bash
# Inside a disposable Linux VM only. The engine must be empty and rootless.
set -euo pipefail
cd "$(dirname "$0")/../../.."
[[ ${B5_DISPOSABLE:-} == yes && $EUID != 0 && ${DOCKER_HOST:-} == unix:///* ]]
unset DOCKER_CONTEXT
docker info --format '{{json .SecurityOptions}}' | jq -e 'any(.[];contains("rootless"))'
docker compose version
test -z "$(docker ps -aq)"
test -z "$(docker volume ls -q)"
umask 077
tmp=$(mktemp -d)
name=proof-$(cat /proc/sys/kernel/random/uuid | cut -c1-12)
project=office-$name
export HOME="$tmp" OFFICE_MANIFEST=$tmp/current.json
mkdir "$tmp/work"
sourcefile=$tmp/executor.yaml
cp packages/executor/compose.yaml "$sourcefile"
hook=$PWD/nix/modules/executor/compose.ts
if [[ ${ENGINE_TCG:-} == yes ]]; then hook=$PWD/nix/tests/fixtures/engine-ready.mjs; fi
jq -n --slurpfile pin nix/tests/fixtures/engine-image.json --arg name "$name" --arg root "$tmp" --arg source "$sourcefile" --arg hook "$hook" \
  --arg compose "$vm/libexec/office-compose" '{
  name:$name, dir:($root+"/work"), stateDir:($root+"/state"),
  cli:{commands:{compose:{description:"Manage Docker Compose services",executable:$compose}}},
  policy:{minimumReleaseAgeHours:72,sources:{registries:["ghcr.io"]}},
  imageLedger:($pin[0] | {(.registry+"/"+.repository+":"+.version+"@"+.digest):{releaseDate,metadata}}),
  compose:{services:{executor:{source:$source,hook:$hook,environment:{EXECUTOR_PORT:"41440"},secretFiles:{},generated:{},spawnLabel:null}},override:null}
}' >"$OFFICE_MANIFEST"
bun --no-install nix/tests/fixtures/admission/state.mjs "$OFFICE_MANIFEST" images
compose() { bun --no-install --no-env-file --config=/dev/null nix/helper/main.ts compose "$@"; }
cleanup() {
  if (( $? != 0 )); then
    docker ps -a --filter "label=com.docker.compose.project=$project" --format '{{.ID}} {{.Status}}'
    for id in $(docker ps -aq --filter "label=com.docker.compose.project=$project"); do
      docker top "$id" -eo pid,comm,etime || :
      docker logs "$id" 2>&1 | grep -Eio 'permission denied|operation not permitted|no such file|not supported|fatal|panic|listening|unhealthy|ready|timeout|migration|error|SIG[A-Z]+' | sort | uniq -c || :
    done
  fi
  if test -e "$tmp/state/compose/applied.json"; then compose down || return 1; fi
  for suffix in data traces; do
    volume=${project}_executor-$suffix
    if docker volume inspect "$volume" >/dev/null 2>&1; then
      [[ $(docker volume inspect --format '{{index .Labels "com.docker.compose.project"}}' "$volume") == "$project" ]]
      docker volume rm "$volume"
    fi
  done
  rm -rf -- "$tmp"
}
trap cleanup EXIT
compose up
echo "PASS: fixture observations: admitted the preloaded image for the engine rehearsal"
compose check
container() { docker ps -q --filter "label=com.docker.compose.project=$project" --filter label=com.docker.compose.service=executor; }
before=$(container)
test -n "$before"
docker port "$before" 4400 | grep -Fx '127.0.0.1:41440'
printf '%s\n' "$name" >"$tmp/proof"
docker cp "$tmp/proof" "$before:/app/data/proof"
printf '%s-traces\n' "$name" >"$tmp/traces"
docker cp "$tmp/traces" "$before:/app/motel-data/proof"
sed -i '/^    init:/a\    labels: {proof: upgraded}' "$sourcefile"
compose up
test "$(container)" = "$before"
compose up --upgrade
compose check
after=$(container)
[[ -n "$after" && $after != "$before" ]]
test "$(docker inspect --format '{{index .Config.Labels "proof"}}' "$after")" = upgraded
archives=("$tmp/state/compose/backups/"*/*.tar)
test "${#archives[@]}" = 2
for archive in "${archives[@]}"; do
  fresh=$(docker volume create)
  restore=$(docker create --network=none --pull=never --mount "source=$fresh,target=/restore" "$(awk '/image:/ {print $2}' "$sourcefile")" true)
  docker cp -a - "$restore:/restore" <"$archive"
  docker cp "$restore:/restore/proof" "$tmp/restored"
  case "$archive" in
    *executor-data.tar) cmp "$tmp/restored" "$tmp/proof" ;;
    *executor-traces.tar) cmp "$tmp/restored" "$tmp/traces" ;;
    *) exit 1 ;;
  esac
  rm "$tmp/restored"
  docker rm "$restore"
  docker volume rm "$fresh"
  tar -tf "$archive" >"$tmp/list"
  if [[ $archive == *executor-data.tar ]]; then
    proof=$(grep -Ex '(\./)?proof' "$tmp/list")
    tar -xOf "$archive" "$proof" | cmp - "$tmp/proof"
  fi
done
echo "PASS: restored both backup archives into fresh volumes and compared proof bytes"
highest=$tmp/state/data/executor/highest-version
cp "$highest" "$tmp/version"
echo 99.0.0 >"$highest"
if compose up >"$tmp/out" 2>&1; then exit 1; fi
grep -F 'refusing Executor downgrade' "$tmp/out"
mv "$tmp/version" "$highest"
test "$(container)" = "$after"
echo "PASS: downgrade refused before stopping healthy service"
docker network disconnect "${project}_default" "$after"
test "$(container)" = "$after"
if compose check >"$tmp/out" 2>&1; then exit 1; fi
grep -F 'Executor health check failed' "$tmp/out"
echo "PASS: running container without reachable health endpoint rejected"
rm "$sourcefile"
compose down
test -z "$(container)"
for suffix in data traces; do docker volume inspect "${project}_executor-$suffix" >/dev/null; done
echo "PASS: real Executor health, hold, volume bytes backed up, upgrade, offline down, retained volumes"
