echo "phase: admission and fixture setup"
(source "$TESTS/fixtures/n3/stage.sh" old new)
owner
cp "$TESTS"/fixtures/lifecycle-{vm.nix,init.sh} .
cp "$TESTS/fixtures/lifecycle-office.nix" office.nix
cp -r "$TESTS/fixtures/third-party/skill" .
cp -r "$TESTS/fixtures/lifecycle-caller" .
sed -i 's/"up", "--upgrade"/"update"/' lifecycle-caller/server.ts
sed -i '/agent.skills/i\    agent.plugins."example.caller".opencode.source = ./lifecycle-caller;' office.nix
sed -i '/jobs.sample = {/,$d' office.nix
notify_interval=15
if [[ $VM_ACCEL == kvm ]]; then notify_interval=5; fi
cat >>office.nix <<'NIX'
    toolsLock = ./tools.lock.json;
    tools.opencode.source = "upstream";
    update = {
      mode = "notify";
      schedule = "*-*-* *:*:00/15";
      directory = "/home/dev/config";
      notifyCommand = [ "/home/dev/notify" ];
      admitCommand = [ "/home/dev/admit" ];
    };
  };
  home.packages = [ pkgs.openssl pkgs.jq ];
  systemd.user.services.office-personal-job-office-update.Service.StandardError = "append:/home/dev/timer-errors";
}
NIX
sed -i 's|modules = \[ ./office.nix \];|modules = [ ./office.nix ./lifecycle-vm.nix ];|' flake.nix
sed -i "s|00/15|00/$notify_interval|" office.nix
cp "$TESTS/fixtures/n3/old.json" tools.lock.json
commit manager
echo "phase: generation builds at ${SECONDS}s"
gen=$(build)
sed -i '/schedule =/c\      schedule = "2099-01-01 00:00:00";' office.nix
quiet=$(build)
mkdir "$HOME/guest"
cp tools.lock.json "$HOME/guest/old.json"
cp /src/nix/tests/fixtures/n3/new.json tools.lock.json
cp tools.lock.json "$HOME/guest/new.json"
sed -i 's/ticker/signal/g' office.nix skill/SKILL.md
hold=$(build)
sed -i 's/"hold"/"restart"/' office.nix
restart=$(build)
# Only the deliberately impossible skill uses a short failure deadline.
# Both guests must observe the missing skill, not merely a timeout.
failure_timeout=45
if [[ $VM_ACCEL == kvm ]]; then failure_timeout=15; fi
sed -i 's|agent.skills.signal.source = ./skill|agent.skills.absent.source = ./lifecycle-caller|;s/readinessTimeout = 150/readinessTimeout = '"$failure_timeout"'/' office.nix
broken=$(build)
sed -i 's|agent.skills.absent.source = ./lifecycle-caller|agent.skills.signal.source = ./skill|;s/readinessTimeout = '"$failure_timeout"'/readinessTimeout = 150/;s/"notify"/"automatic"/' office.nix
sed -i '/schedule =/c\      schedule = "*-*-* *:*:00/10";' office.nix
automatic=$(build)
cp "$HOME/guest/old.json" tools.lock.json
vm=$(realpath "$gen/home-path")
printf 'gen=%s\nquiet=%s\n' "$gen" "$quiet" >"$HOME/guest/inputs"
echo "notify_interval=$notify_interval" >>"$HOME/guest/inputs"
for id in hold restart broken automatic; do
  path=${!id}
  drv=$(nix-store -qd "$path")
  cat >"$HOME/guest/$id.nix" <<NIX
{ outputs = { self }: {
  homeConfigurations.personal.activationPackage =
    assert (builtins.fromJSON (builtins.readFile ./tools.lock.json)).tools.opencode.version == "2.5.1";
    { type = "derivation"; name = "home-manager-generation"; outputName = "out";
      outPath = "$path"; drvPath = "$drv"; };
}; }
NIX
done
# The guest consumes a tiny flake selecting prebuilt outputs. Bind its actual
# automatic-switch input tree to the rollback fixture, not the host VM flake.
mkdir reviewed
cp "$HOME/guest/automatic.nix" reviewed/flake.nix
echo '{"nodes":{"root":{}},"root":"root","version":7}' >reviewed/flake.lock
cp tools.lock.json reviewed/
git add reviewed
sed -i '/^    update = {/i\    manifest.update.reviewedSource = lib.mkForce "${./reviewed}";' office.nix
rollback=$(build)
printf 'rollback=%s\n' "$rollback" >>"$HOME/guest/inputs"
cat >"$HOME/guest/session" <<EOS
#!/bin/sh
set -eu
export PATH=$vm/bin:$PATH:/bin HOME=/home/dev USER=dev LOGNAME=dev
export NIX_CONFIG='$NIX_CONFIG
substituters =
flake-registry ='
export XDG_RUNTIME_DIR=/run/user/1000
export vm=$vm PAGER=cat NIX_PAGER=cat
EOS
cat >>"$HOME/guest/session" <<'EOS'
mkdir -p "$HOME" "$XDG_RUNTIME_DIR" /run/systemd/system /etc /tmp /var /usr/bin /dev/pts
mount -t devpts devpts /dev/pts
chmod 1777 /tmp
ln -s /proc/self/fd /dev/fd
ln -s "$(command -v env)" /usr/bin/env
ip link set lo up
echo "127.0.0.1 api.github.com localhost" >/etc/hosts
echo 0 >/proc/sys/net/ipv4/ip_unprivileged_port_start
printf 'root:x:0:0::/root:/bin/sh\ndev:x:1000:1000::/home/dev:/bin/sh\n' >/etc/passwd
printf 'root:x:0:\ndev:x:1000:\n' >/etc/group
cat /proc/sys/kernel/random/uuid | stdbuf -oL tr -d - >/etc/machine-id
mkdir -p /sys/fs/cgroup/init /sys/fs/cgroup/user
echo $$ >/sys/fs/cgroup/init/cgroup.procs
echo '+cpu +memory +pids' >/sys/fs/cgroup/cgroup.subtree_control
chown -R 1000:1000 /sys/fs/cgroup/user "$HOME" "$XDG_RUNTIME_DIR"
chmod 700 "$XDG_RUNTIME_DIR"
echo $$ >/sys/fs/cgroup/user/cgroup.procs
if setpriv --reuid=1000 --regid=1000 --clear-groups bash /tests/run </dev/null; then echo GUEST-PASS; else echo GUEST-FAIL; fi
/bin/poweroff -f
EOS
cp "$TESTS/fixtures/update-guest.sh" "$HOME/guest/run"
echo "phase: guest at ${SECONDS}s"
timeout 1500 "$vm/bin/guest" | stdbuf -oL tr -d '\r' | tee "$HOME/console"
grep -qx GUEST-PASS "$HOME/console"
