{ config, lib, pkgs, ... }:
let
  cfg = config.office.rootlessDocker;
  docker = pkgs.writeShellScriptBin "docker" ''
    : "''${XDG_RUNTIME_DIR:?need a systemd user session}"
    unset DOCKER_CONTEXT
    export DOCKER_HOST="unix://$XDG_RUNTIME_DIR/docker.sock"
    exec ${pkgs.docker}/bin/docker "$@"
  '';
  engine = pkgs.writeShellScript "office-rootless-engine" ''
    set -eu
    export PATH=${lib.makeBinPath (with pkgs; [
      pkgs.docker rootlesskit slirp4netns iptables nftables iproute2 coreutils util-linux
    ])}:/usr/bin
    for tool in newuidmap newgidmap; do
      test -x "/usr/bin/$tool" && test -u "/usr/bin/$tool" || {
        echo "need host setuid /usr/bin/$tool" >&2; exit 1;
      }
    done
    export _DOCKERD_ROOTLESS_CHILD=1
    export DOCKERD_ROOTLESS_ROOTLESSKIT_STATE_DIR="$XDG_RUNTIME_DIR/office-rootlesskit"
    exec rootlesskit --state-dir="$DOCKERD_ROOTLESS_ROOTLESSKIT_STATE_DIR" \
      --net=slirp4netns --disable-host-loopback --port-driver=builtin \
      --copy-up=/etc --copy-up=/run --propagation=rslave \
      ${pkgs.docker}/bin/dockerd --rootless --host="unix://$XDG_RUNTIME_DIR/docker.sock" \
      --data-root="$HOME/.local/share/office-rootless-docker" \
      --exec-root="$XDG_RUNTIME_DIR/office-docker" --pidfile="$XDG_RUNTIME_DIR/office-docker.pid" \
      --exec-opt native.cgroupdriver=cgroupfs
  '';
in {
  options.office.rootlessDocker.enable = lib.mkEnableOption "a dedicated local rootless Docker engine";
  config = lib.mkIf cfg.enable {
    office.machine.manage = true;
    office.compose.dockerDirectory = "${docker}/bin";
    home.packages = [ docker ];
    home.file.".docker/cli-plugins/docker-compose".source = "${pkgs.docker-compose}/bin/docker-compose";
    home.file.".docker/cli-plugins/docker-buildx".source = "${pkgs.docker-buildx}/bin/docker-buildx";
    systemd.user.services.office-rootless-docker = {
      Unit.Description = "Office rootless Docker";
      Service = { ExecStart = "${engine}"; Delegate = true; KillMode = "mixed"; };
      Install.WantedBy = [ "default.target" ];
    };
  };
}
