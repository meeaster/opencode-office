{ pkgs, lib, server, passwordFile, package, systemd }:
import ../desktop/adapt.nix {
  inherit pkgs;
  name = "opencode";
  settings = lib.optionalAttrs server.enable {
    url = "http://127.0.0.1:${toString server.port}";
    inherit passwordFile;
    version = lib.getVersion package;
    executable = lib.getExe package;
  };
  prepare = ''
    mkdir context helper
    cp ${../../../packages/opencode/context}/{api,args,first-turn,read,report}.ts context/
    cp ${../../helper}/{listener,runtime}.ts helper/
    cp ${../../../packages/opencode/unit-state.ts} unit-state.ts
    chmod u+w unit-state.ts context/*.ts
    substituteInPlace unit-state.ts \
      --replace-fail 'pkg-opencode.server.service' 'opencode.service' \
      --replace-fail '"systemctl"' '"${systemd}/bin/systemctl"'
    cp ${./desktop-local.mjs} desktop/server/local.ts
    substituteInPlace desktop/server/context.ts --replace-fail '@office/core/sdk' './local.ts'
    substituteInPlace context/{api,read}.ts --replace-fail '@office/core/sdk' '../desktop/server/local.ts'
  '';
}
