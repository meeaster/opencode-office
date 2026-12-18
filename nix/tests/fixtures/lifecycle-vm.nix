{ pkgs, ... }:
let
  kernel = pkgs.linux;
  modules = pkgs.makeModulesClosure {
    kernel = kernel.modules;
    firmware = pkgs.emptyDirectory;
    rootModules = [ "9p" "9pnet_virtio" "virtio_pci" "overlay" ];
  };
  initrd = pkgs.makeInitrd {
    contents = [
      { object = pkgs.busybox; symlink = "/bin"; suffix = "/bin"; }
      { object = pkgs.kmod; symlink = "/kmod"; }
      { object = modules; symlink = "/lib"; suffix = "/lib"; }
      { object = pkgs.writeScript "init" (builtins.readFile ./lifecycle-init.sh); symlink = "/init"; }
    ];
  };
in {
  home.packages = [ pkgs.systemd pkgs.dbus (pkgs.writeShellScriptBin "guest" ''
    accel=tcg cpu=max
    if [[ -c /dev/kvm ]]; then accel=kvm cpu=host; fi
    echo "guest acceleration: $accel"
    exec ${pkgs.qemu}/bin/qemu-system-x86_64 -machine accel=$accel -cpu $cpu -m 3072 -smp 2 \
      -kernel ${kernel}/bzImage -initrd ${initrd}/initrd -append 'console=ttyS0 quiet panic=1' \
      -nographic -no-reboot -nic none -virtfs local,path=/nix,mount_tag=nix,security_model=none,readonly=on \
      -virtfs local,path="$HOME/guest",mount_tag=tests,security_model=none,readonly=on
  '') ];
}
