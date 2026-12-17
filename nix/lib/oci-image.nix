# An office's Home Manager configuration as an OCI image: the same evaluated modules, deployed as
# a container instead of activated on a host. The image holds only the tools the office's packages
# consume (home.path) and its OpenCode server command; state and secrets are mounted at run time.
pkgs: home:
let
  c = home.config;
  o = c.office;
  s = o.opencode.server;
in
assert s.enable && s.stateDir != null;
pkgs.dockerTools.streamLayeredImage {
  name = "office-${o.name}";
  tag = "office";
  contents = [ c.home.path ];
  extraCommands = ''
    mkdir -p tmp .${s.stateDir} .${o.dir}
    chmod 1777 tmp
    # The image has no Home Manager activation to publish the server's profile.
    mkdir -p ${pkgs.lib.escapeShellArg ".${builtins.dirOf c.home.profileDirectory}"}
    ln -s ${c.home.path} ${pkgs.lib.escapeShellArg ".${c.home.profileDirectory}"}
  '';
  fakeRootCommands = "chown 1000:1000 .${s.stateDir} .${o.dir}";
  config = {
    User = "1000:1000";
    Entrypoint = [ "${s.command}" ];
    Env = [ "PATH=${c.home.path}/bin" "HOME=${s.stateDir}/home" ];
    ExposedPorts."${toString s.port}/tcp" = { };
    Volumes."${s.stateDir}" = { };
    WorkingDir = o.dir;
    Labels."office.name" = o.name;
  };
}
