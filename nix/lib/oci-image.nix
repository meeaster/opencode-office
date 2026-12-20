# Reuse the selected activation steps, without running Home Manager in the container.
pkgs: home:
let
  inherit (pkgs) lib;
  c = home.config;
  o = c.office;
  s = o.opencode.server;
  state = lib.escapeShellArg ".${s.stateDir}";
  prepare = pkgs.writeShellScript "office-${o.name}-prepare" ''
    set -eu
    umask 077
    export PATH=${pkgs.coreutils}/bin:"$PATH"
    mkdir -p ${lib.escapeShellArg o.dir}
    run() { "$@"; }
    ${c.home.activation.officeSeeds.data}
    ${c.home.activation.officePlugins.data}
    ${lib.optionalString o.opencode.projectConfig c.home.activation.officeOpenCodeConfig.data}
    ${c.home.activation.officeSkills.data}
  '';
  start = pkgs.writeShellScript "office-${o.name}-start" ''
    set -eu
    ${prepare}
    exec ${s.command}
  '';
  require = condition: message: lib.assertMsg condition "office.lib.ociImage: ${message}";
in
assert require (s.enable && s.stateDir != null && s.stateDir != "/") "enable office.opencode.server and set server.stateDir";
assert require (lib.all (lib.hasPrefix "${s.stateDir}/") [ o.stateDir o.dir ]) "put office.stateDir and office.dir under server.stateDir";
assert require (!o.secretStore.enable) "office.secretStore requires host identity and delivery; use mounted office.secrets paths";
assert require (o.lifecycle == {} && lib.attrNames o.services == [ "opencode" ] && !(lib.any (j: j.enable) (lib.attrValues o.jobs)))
  "remove host lifecycle providers, additional services and timers";
assert require (!o.shell.enable && !o.commit-hooks.enable && o.opencode.desktopPlugins == {}) "remove host shell, commit hooks and desktop plugins";
assert builtins.seq home.activationPackage true;
(pkgs.dockerTools.streamLayeredImage {
  name = "office-${o.name}";
  tag = "office";
  contents = [ c.home.path ];
  extraCommands = ''
    mkdir -p tmp ${state}
    chmod 1777 tmp
    mkdir -p ${lib.escapeShellArg ".${builtins.dirOf c.home.profileDirectory}"}
    ln -s ${c.home.path} ${lib.escapeShellArg ".${c.home.profileDirectory}"}
  '';
  fakeRootCommands = "chown 1000:1000 ${state}";
  config = {
    User = "1000:1000";
    Entrypoint = [ "${start}" ];
    Env = [ "PATH=${c.home.path}/bin" "HOME=${s.stateDir}/home" ];
    ExposedPorts."${toString s.port}/tcp" = { };
    Volumes."${s.stateDir}" = { };
    WorkingDir = s.stateDir;
    Labels."office.name" = o.name;
  };
}) // { inherit prepare; }
