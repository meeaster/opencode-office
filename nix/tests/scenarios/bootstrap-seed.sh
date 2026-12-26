# Evaluation only: never realize Docker or run a systemd user manager here.
cd /src
jq -e --slurpfile pins nix/bootstrap/pins.json --slurpfile lock flake.lock '
  . as $git | $pins[0].trustedSeed as $seed |
  all(["nixpkgs","home-manager"][];
    . as $id | $lock[0].nodes[$id].locked as $l |
    $git["github:\($l.owner)/\($l.repo)/\($l.rev)"] as $event |
    $event.kind == "forge-event" and
    ($event.metadata | startswith("https://api.github.com/repos/\($l.owner)/\($l.repo)/")) and
    $event.narHash == $l.narHash and
    $event.time == (if $id == "nixpkgs" then $seed.nixpkgsEvent else $seed.homeManagerEvent end))
' nix/policy/git.json
pass "both sealed seed revisions bind the reviewed forge events and NAR hashes"
nix eval --no-update-lock-file --raw "$OFFICE#lib" --apply 'lib: (lib.mkOffice { modules = [{
  home = { username = "dev"; homeDirectory = "/home/dev"; stateVersion = "26.11"; };
  office.name = "personal"; office.policy.sources.flakes = [ "file:///src" ];
}]; }).activationPackage.drvPath' | grep -E '^/nix/store/[a-z0-9]{32}-.*\.drv$'
pass "frozen personal seed evaluates"
nix eval --impure --json --expr '
  let office = builtins.getFlake "git+file:///src";
      home = office.lib.mkOffice { modules = [ /src/nix/bootstrap/rootless.nix {
        home = { username = "dev"; homeDirectory = "/home/dev"; stateVersion = "26.11"; };
        office.name = "engine";
        office.compose.enable = true;
        office.rootlessDocker.enable = true;
      } ]; };
      c = home.config;
  in {
    drv = home.activationPackage.drvPath;
    unit = c.systemd.user.services.office-rootless-docker.Service;
    docker = c.office.compose.dockerDirectory;
    compose = c.home.file.".docker/cli-plugins/docker-compose".source;
    buildx = c.home.file.".docker/cli-plugins/docker-buildx".source;
  }' | jq -e '.unit.Delegate and (.unit.ExecStart[0] | contains("office-rootless-engine")) and
    (.docker | endswith("-docker/bin")) and (.compose | endswith("/docker-compose")) and (.buildx | endswith("/docker-buildx"))'
pass "rootless user unit, Compose and buildx evaluate against locked nixpkgs"
(
  unset NIX_CONFIG
  export NIX_USER_CONF_FILES=/src/nix/bootstrap/nix.conf
  nix config show | grep -E '^(experimental-features|substituters|trusted-public-keys|require-sigs|accept-flake-config|flake-registry|nix-path|use-registries) ='
  source nix/bootstrap/bootstrap.sh
  seed
  settings
)
pass "the pinned Nix client reports the expected effective settings"
