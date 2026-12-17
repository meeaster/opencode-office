#!/bin/sh
set -ex
export PATH=/bin
mount -t devtmpfs dev /dev
mount -t proc proc /proc
mount -t sysfs sys /sys
mount -t cgroup2 none /sys/fs/cgroup
for mod in virtio_pci 9pnet_virtio 9p overlay virtio_blk ext4; do /kmod/bin/modprobe "$mod"; done
mkdir /lower /tests /rw
mount -t tmpfs tmpfs /rw
mount -t 9p -o trans=virtio,version=9p2000.L,cache=loose,msize=1048576,ro nix /lower
mount -t 9p -o trans=virtio,version=9p2000.L,ro tests /tests
mkdir /rw/u /rw/w
mount -t overlay overlay -o lowerdir=/lower,upperdir=/rw/u,workdir=/rw/w /nix
# runc cannot pivot_root from the initial ramfs. Give PID 1 a real mount.
mkdir /rootfs
mount -t tmpfs tmpfs /rootfs
cp -a /bin /rootfs/bin
for fs in lower tests rw sys dev proc nix; do
  mkdir "/rootfs/$fs"
  mount --move "/$fs" "/rootfs/$fs"
done
exec switch_root /rootfs /bin/sh /tests/session
