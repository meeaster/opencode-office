{ pkgs, ... }:
let
  kernel = pkgs.linux;
  modules = pkgs.makeModulesClosure {
    kernel = kernel.modules;
    firmware = pkgs.emptyDirectory;
    rootModules = [ "9p" "9pnet_virtio" "virtio_pci" "overlay" "virtio_blk" "ext4" ];
  };
  initrd = pkgs.makeInitrd {
    contents = [
      { object = pkgs.busybox; symlink = "/bin"; suffix = "/bin"; }
      { object = pkgs.kmod; symlink = "/kmod"; }
      { object = modules; symlink = "/lib"; suffix = "/lib"; }
      { object = pkgs.writeScript "init" (builtins.readFile ./engine-init.sh); symlink = "/init"; }
    ];
  };
in {
  home.packages = [ pkgs.systemd pkgs.dbus pkgs.e2fsprogs (pkgs.writeShellScriptBin "guest" ''
    cpu=max
    # The guest must read the simulated RTC, not the host wall clock.
    if [[ $VM_ACCEL == kvm ]]; then cpu=host,kvmclock=off; fi
    echo "guest acceleration: $VM_ACCEL"
    exec ${pkgs.qemu}/bin/qemu-system-x86_64 -machine accel="$VM_ACCEL" -cpu $cpu -m 3072 -smp 2 \
      -rtc base="$1" -drive file="$HOME/disk",format=raw,if=virtio \
      -kernel ${kernel}/bzImage -initrd ${initrd}/initrd -append 'console=ttyS0 quiet panic=1' \
      -nographic -no-reboot -nic none -virtfs local,path=/nix,mount_tag=nix,security_model=none,readonly=on \
      -virtfs local,path="$HOME/guest",mount_tag=tests,security_model=none,readonly=on
  '') ];
}
