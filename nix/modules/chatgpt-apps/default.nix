{ config, lib, pkgs, ... }:
let
  inherit (lib) types mkOption;
  o = config.office;
  cfg = o.chatgpt-apps;
  settings = {
    inherit (cfg) connectors;
    bridge_port = cfg.bridgePort;
    executor_app = cfg.executorApp;
    opencode_mcp = cfg.opencodeMcp;
    show_unselected_connectors = cfg.showUnselectedConnectors;
  };
  helper = pkgs.callPackage ../../pkgs/office.nix {};
  start = pkgs.writeShellScript "chatgpt-apps" ''
    set -eu
    export PATH=${lib.makeBinPath [ helper pkgs.coreutils pkgs.bash ]}:${lib.escapeShellArg "${config.home.profileDirectory}/bin"}:$PATH
    unset BUN_OPTIONS NODE_OPTIONS NODE_PATH
    cd ${lib.escapeShellArg o.manifest.applied}
    exec ${pkgs.bun}/bin/bun --no-install --no-env-file --config=/dev/null ${../../../packages/chatgpt-apps/bridge/dist/main.js}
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
    ${lib.optionalString cfg.executorApp ''await probe("/mcp", "CHATGPT_APPS_BRIDGE_KEY")''}
    ${lib.optionalString cfg.opencodeMcp ''await probe("/mcp/office-readiness", "CHATGPT_APPS_OPENCODE_KEY")''}
  '';
in {
  options.office.chatgpt-apps = {
    enable = lib.mkEnableOption "ChatGPT connector bridge";
    bridgePort = mkOption { type = types.ints.between 1024 65535; default = 41442; };
    executorApp = lib.mkEnableOption "ChatGPT Executor app";
    opencodeMcp = mkOption { type = types.bool; default = !cfg.executorApp; };
    connectors = mkOption { type = types.listOf types.nonEmptyStr; default = []; };
    showUnselectedConnectors = lib.mkEnableOption "other linked connectors in the MCP picker";
  };
  config = lib.mkMerge [
    { office.opencode.corePatches.chatgpt-apps = lib.mkIf (o.opencode.bundles ? chatgpt-apps) (''
      substituteInPlace packages/chatgpt-apps/plugin/credential.ts \
        --replace-fail 'execFile("office"' 'execFile("${helper}/bin/office"'
    ''); }
    (lib.mkIf cfg.enable (lib.mkMerge [
      { warnings = lib.optional (!o.opencode.enable) "office.chatgpt-apps: plugin undelivered; enable office.opencode.enable"; }
      { office.opencode.bundles.chatgpt-apps = lib.mkIf o.opencode.enable { inherit settings; }; }
      {
        assertions = [{ assertion = lib.unique cfg.connectors == cfg.connectors; message = "office.chatgpt-apps.connectors must be unique"; }];
        office.executor.apps.chatgpt-apps = lib.mkIf cfg.executorApp { source = ../../../packages/chatgpt-apps/executor-app; inherit settings; };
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
