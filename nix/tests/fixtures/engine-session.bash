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
mount -t ext4 /dev/vda /home
mkdir -p "$HOME"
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
sync
/bin/poweroff -f
EOS
