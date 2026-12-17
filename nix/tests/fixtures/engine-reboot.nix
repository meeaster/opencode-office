{ pkgs, ... }: {
  imports = [ ./engine-vm.nix ];
  home = { username = "dev"; homeDirectory = "/home/dev"; stateVersion = "26.11"; };
  office = {
    name = "personal";
    services.probe.unit = "${pkgs.writeText "probe.service" ''
      [Unit]
      Description=Held probe
      [Service]
      ExecStart=${pkgs.writeShellScript "probe" ''
        echo approved-A >> /home/dev/starts
        exec ${pkgs.coreutils}/bin/sleep infinity
      ''}
      [Install]
      WantedBy=default.target
    ''}";
    jobs.daily = {
      schedule = "*-*-* 12:00:00 UTC";
      command = "date -u +%F >> runs";
    };
  };
}
