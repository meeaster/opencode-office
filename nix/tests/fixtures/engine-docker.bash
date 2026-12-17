source /tests/manager
export DOCKER_HOST="unix://$XDG_RUNTIME_DIR/docker.sock"
cat /proc/sys/user/max_user_namespaces /etc/subuid /etc/subgid /sys/fs/cgroup/user/cgroup.controllers
unshare -Ur id
mkdir -p "$HOME/.docker/cli-plugins"
ln -s "$(command -v docker-compose)" "$HOME/.docker/cli-plugins/docker-compose"
docker compose version
start-engine >daemon.log 2>&1 &
daemon=$!
trap 'tail -80 daemon.log; kill "$daemon" || :' EXIT
for i in {1..120}; do
  [[ -S $XDG_RUNTIME_DIR/docker.sock ]] && docker info >/dev/null 2>&1 && break
  kill -0 "$daemon"
  sleep 1
done
docker info --format '{{json .SecurityOptions}}' | jq -e 'any(.[];contains("rootless"))'
test -z "$(docker ps -aq)"
test -z "$(docker volume ls -q)"
echo 'PASS: rootless Docker and Compose in networkless guest'
tar xf /tests/source.tar
docker load -i /tests/executor.tar
ref=$(awk '/image:/ {print $2}' packages/executor/compose.yaml)
docker image inspect "$ref" --format '{{json .RepoDigests}}'
mkdir -p /tmp/docker-config/cli-plugins
ln -s "$(command -v docker-compose)" /tmp/docker-config/cli-plugins/docker-compose
export DOCKER_CONFIG=/tmp/docker-config
B5_DISPOSABLE=yes bash nix/tests/scenarios/services-engine.bash
