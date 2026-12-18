echo "phase: admission and fixture setup"
owner
cp "$TESTS"/fixtures/lifecycle-{vm.nix,init.sh} .
sed -i 's|modules = \[ ./office.nix \];|modules = [ ./office.nix ./lifecycle-vm.nix ];|' flake.nix
cp "$TESTS/fixtures/lifecycle-office.nix" office.nix
with_opencode
cp -r "$TESTS/fixtures/third-party/skill" .
cp -r "$TESTS/fixtures/lifecycle-caller" .
sed -i '/agent.skills/i\    agent.plugins."example.caller".opencode.source = ./lifecycle-caller;' office.nix
commit manager
echo "phase: generation builds at ${SECONDS}s"
gen=$(build)
sed -i "s/ticker/signal/g; s|00/15|00/20|" office.nix skill/SKILL.md
v2=$(build)
sed -i "s/hold/restart/" office.nix
restart=$(build)
# Only the deliberately impossible skill uses a short failure deadline.
# Both guests must observe the missing skill, not merely a timeout.
failure_timeout=45
if [[ $VM_ACCEL == kvm ]]; then failure_timeout=15; fi
sed -i "s|agent.skills.signal.source = ./skill|agent.skills.absent.source = ./lifecycle-caller|;s/restart/hold/;s/readinessTimeout = 150/readinessTimeout = $failure_timeout/" office.nix
sed -i "/jobs.sample = {/a\\      enable = false;" office.nix
disabled=$(build)
grep cgroup /proc/mounts
grep CapEff /proc/self/status
mkdir "$HOME/guest"
vm=$(realpath "$gen/home-path")
# Nix treats every store path in /proc/*/environ as a GC root. Pass test
# inputs as unexported shell assignments so expiring the profiles is real.
printf 'gen=%s\nv2=%s\nrestart=%s\ndisabled=%s\n' "$gen" "$v2" "$restart" "$disabled" >"$HOME/guest/inputs"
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
cp "$TESTS/fixtures/lifecycle-guest.sh" "$HOME/guest/run"
echo "phase: guest at ${SECONDS}s"
timeout 1500 "$vm/bin/guest" | stdbuf -oL tr -d '\r' | tee "$HOME/console"
grep -qx GUEST-PASS "$HOME/console"
