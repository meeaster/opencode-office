{ pkgs, ... }: {
  imports = [ ./engine-vm.nix ];
  home = { username = "dev"; homeDirectory = "/home/dev"; stateVersion = "26.11"; };
  office.name = "engine";
  home.packages = with pkgs; [
    docker docker-compose rootlesskit slirp4netns shadow iptables nftables
    (writeShellScriptBin "start-engine" ''
      export _DOCKERD_ROOTLESS_CHILD=1
      export DOCKERD_ROOTLESS_ROOTLESSKIT_STATE_DIR="$XDG_RUNTIME_DIR/rootlesskit"
      exec rootlesskit --state-dir="$DOCKERD_ROOTLESS_ROOTLESSKIT_STATE_DIR" \
        --net=slirp4netns --disable-host-loopback --port-driver=builtin \
        --copy-up=/etc --copy-up=/run --propagation=rslave \
        dockerd --rootless --host="unix://$XDG_RUNTIME_DIR/docker.sock" \
        --data-root="$HOME/data" --exec-root="$XDG_RUNTIME_DIR/docker" \
        --pidfile="$XDG_RUNTIME_DIR/docker.pid" --exec-opt native.cgroupdriver=cgroupfs --feature containerd-snapshotter=true --storage-driver=overlayfs
    '')
  ];
}
