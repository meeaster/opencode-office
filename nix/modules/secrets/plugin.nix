# Bind the existing application plugins to this office. Only the application
# settings reader gets the snapshot root; Executor and secret watchers need the
# actual workspace, not the location of a store-loaded plugin.
{ pkgs, config, lib }:
name: settings:
let
  o = config.office;
  package = ../../../packages + "/${name}";
  # Keep a held bridge (including a crash restart) on its approved listener.
  root = "${o.stateDir}/integrations/${name}" +
    lib.optionalString (name == "chatgpt-apps") "-${toString settings.bridge_port}";
  snapshot = pkgs.writeText "${name}-settings.json" (builtins.toJSON { packages.${name} = settings; });
  marker = pkgs.writeText "office-marker.json" ''{"office":{"format":1}}'';
  adapter = pkgs.writeText "settings.ts" ''
    import { Effect, Option, Stream } from "effect"
    import { readAppliedSettingsAs as read, watchAppliedSettingsAs as watch } from "./sdk"
    const root = ${builtins.toJSON root}
    const workspace = ${builtins.toJSON o.dir}
    export const officeRootOf = () => Effect.succeed(workspace)
    export const officeRootAt = path => Effect.succeed(path === workspace || path.startsWith(workspace + "/") ? Option.some(workspace) : Option.none())
    export const packageFolderOf = () => Effect.succeed("${package}")
    export const watchPackageFolder = () => Stream.empty
    export const readAppliedSettingsAs = (_, ...args) => read(root, ...args)
    export const watchAppliedSettingsAs = (_, ...args) => watch(root, ...args)
  '';
  bundle = pkgs.runCommand "office-${name}-plugin" { nativeBuildInputs = [ pkgs.bun ]; } ''
    cp -r ${package}/plugin .
    chmod -R u+w plugin
    cp ${adapter} settings-adapter.ts
    sed '/^export .*from "\.\/inspection.ts"/d' ${../../../sdk/applied-settings.ts} > sdk.ts
    ${lib.optionalString (name == "executor") ''
      cp ${package}/{settings,connection,session}.ts .
    ''}
    ${lib.optionalString (name == "chatgpt-apps") ''
      cp ${package}/route.ts .
      substituteInPlace plugin/credential.ts --replace-fail 'execFile("office"' 'execFile("${pkgs.callPackage ../../pkgs/office.nix {}}/bin/office"'
    ''}
    ${lib.optionalString (name == "github" || name == "design") ''
      echo ${lib.escapeShellArg "const identity = ${builtins.toJSON o.secretStore.identity};"} > secrets.ts
      sed -e '/^import .*@office\/core/d' \
        -e 's|const sops = yield.*|const sops = { success: {status:"ready", path:"${o.tools.sops.package or pkgs.sops}/bin/sops"} };|' \
        -e '/if (Result.isFailure(sops)/,+2d' \
        -e 's|encoding: "utf8", maxBuffer|env: { SOPS_AGE_KEY_FILE: identity }, encoding: "utf8", maxBuffer|' \
        ${../../../packages/secrets/applied.ts} >> secrets.ts
    ''}
    sed -i 's|@office/core/sdk/applied-settings|../settings-adapter|g;s|@office/core/secrets/applied|../secrets|g' plugin/*.ts
    cat >server.ts <<'EOF'
    import plugin from "./plugin/index"
    export default { ...plugin, id: "office.core.${name}" }
    EOF
    mkdir "$out"
    bun --no-install build --target=bun --external effect --external @opencode/plugin --outfile="$out/server.js" server.ts
  '';
in {
  office.agent.plugins."office.core.${name}".opencode.source = bundle;
  home.activation."officeIntegration-${name}" = lib.hm.dag.entryAfter [ "writeBoundary" ] ''
    run ${pkgs.coreutils}/bin/install -Dm600 ${marker} ${lib.escapeShellArg "${root}/package.json"}
    run ${pkgs.coreutils}/bin/install -Dm600 ${snapshot} ${lib.escapeShellArg "${root}/.office/runtime/settings.json"}
  '';
}
