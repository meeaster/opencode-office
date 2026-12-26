{ config, lib, pkgs, ... }:
let
  inherit (lib) types mkOption;
  o = config.office;
  cfg = o.chatgpt-apps;
  settings = {
    inherit (cfg) connectors;
    bridge_port = cfg.bridgePort;
    executor_app = false;
    opencode_mcp = cfg.opencodeMcp;
    show_unselected_connectors = cfg.showUnselectedConnectors;
  };
  helper = pkgs.callPackage ../../pkgs/office.nix {};
  runtime = ../desktop/runtime;
  deps = assert (import ../../policy/coverage.nix { inherit (pkgs) lib; }).npm (runtime + "/package-lock.json");
    pkgs.buildNpmPackage {
      src = runtime;
      pname = "desktop-runtime";
      version = "1.0.0";
      npmDeps = pkgs.importNpmLock { npmRoot = runtime; };
      npmConfigHook = pkgs.importNpmLock.npmConfigHook;
      npmFlags = [ "--ignore-scripts" ];
      dontNpmBuild = true;
      installPhase = "mkdir -p $out; cp -rL node_modules $out/";
    };
  bridge = pkgs.runCommand "chatgpt-apps-bridge" { nativeBuildInputs = [ pkgs.bun ]; } ''
    export HOME="$TMPDIR/home"
    mkdir -p "$HOME" build/chatgpt-apps build/node_modules/@office/core
    cp -r ${../../../packages/chatgpt-apps}/{bridge,plugin,route.ts} build/chatgpt-apps/
    cp -r ${../../../sdk} build/node_modules/@office/core/sdk
    cp ${../../../package.json} build/node_modules/@office/core/package.json
    cp -rL ${deps}/node_modules/. build/node_modules/
    cd build
    bun --no-install --no-env-file --config=/dev/null build chatgpt-apps/bridge/main.ts --target bun --minify --outfile "$out"
  '';
  start = pkgs.writeShellScript "chatgpt-apps" ''
    set -eu
    export PATH=${lib.makeBinPath [ helper pkgs.coreutils pkgs.bash ]}:${lib.escapeShellArg "${config.home.profileDirectory}/bin"}:$PATH
    export OFFICE_APPLIED_SETTINGS=${lib.escapeShellArg "${o.manifest.applied}/settings.json"}
    unset BUN_OPTIONS NODE_OPTIONS NODE_PATH
    cd ${lib.escapeShellArg o.manifest.applied}
    exec ${pkgs.bun}/bin/bun --no-install --no-env-file --config=/dev/null ${bridge}
  '';
  probe = pkgs.writeText "chatgpt-ready.js" ''
    const port = ${toString cfg.bridgePort}
    async function probe(path, name, method = "POST") {
      const child = Bun.spawnSync(["${helper}/bin/office","secrets","get","chatgpt-apps",name])
      if (!child.success) process.exit(1)
      const headers = { authorization: "Bearer " + child.stdout.toString(), "content-type":"application/json" }
      const body = method === "GET" ? undefined : JSON.stringify({ jsonrpc:"2.0", id:1, method:"initialize", params:{ protocolVersion:"2025-06-18", capabilities:{}, clientInfo:{name:"office",version:"1"} } })
      const response = await fetch("http://127.0.0.1:"+port+path,{method,headers,body,redirect:"error",signal:AbortSignal.timeout(2000)})
      if (method === "GET" ? response.status !== 204 : (await response.json()).result?.serverInfo?.name !== "chatgpt-apps") process.exit(1)
    }
    await probe("/ready", "CHATGPT_APPS_OPENCODE_KEY", "GET")
    ${lib.optionalString cfg.opencodeMcp ''await probe("/mcp/office-readiness", "CHATGPT_APPS_OPENCODE_KEY")''}
  '';
in {
  options.office.chatgpt-apps = {
    enable = lib.mkEnableOption "ChatGPT connector bridge";
    bridgePort = mkOption { type = types.ints.between 1024 65535; default = 41442; };
    opencodeMcp = mkOption { type = types.bool; default = true; };
    connectors = mkOption { type = types.listOf types.nonEmptyStr; default = []; };
    showUnselectedConnectors = lib.mkEnableOption "other linked connectors in the MCP picker";
  };
  config = lib.mkMerge [
    (lib.mkIf cfg.enable (lib.mkMerge [
      { warnings = lib.optional (!o.opencode.enable) "office.chatgpt-apps: plugin undelivered; enable office.opencode.enable"; }
      { office.opencode.bundles.chatgpt-apps = lib.mkIf o.opencode.enable { inherit settings; }; }
      {
        assertions = [{ assertion = lib.unique cfg.connectors == cfg.connectors; message = "office.chatgpt-apps.connectors must be unique"; }];
        office.secretStore.enable = lib.mkDefault true;
        office.secretStore.entries = {
          "chatgpt-apps.CHATGPT_APPS_BRIDGE_KEY".generate = "hex";
          "chatgpt-apps.CHATGPT_APPS_OPENCODE_KEY".generate = "hex";
        };
        office.opencode.serviceSettings.chatgpt-apps = settings;
        office.services.chatgpt-apps.unit = "${pkgs.writeText "chatgpt-apps.service" ''
          [Unit]
          Description=ChatGPT connector MCP service
          [Service]
          Type=exec
          UMask=0077
          ExecStart=${start}
          Restart=on-failure
          RestartSec=5
          [Install]
          WantedBy=default.target
        ''}";
        office.checks.chatgpt-apps = "${pkgs.bun}/bin/bun --no-env-file --no-install --config=/dev/null ${probe}";
      }
    ]))
  ];
}
