{ config, lib, pkgs, ... }:
let
  inherit (lib) mkOption types;
  o = config.office;
  inherit (o) agent;
  cfg = o.opencode;
  inherit (cfg) server;
  json = pkgs.formats.json {};
  plugins = lib.filterAttrs (_: p: p.opencode != null) agent.plugins;
  expect = {
    skills = lib.attrNames agent.skills;
    mcp = lib.attrNames agent.mcp;
    plugins = lib.attrNames plugins;
  };
  settings = lib.recursiveUpdate {
    mcp = lib.mapAttrs (_: m: {
      type = "local"; command = m.launch;
    } // lib.optionalAttrs (m.environment != {}) { inherit (m) environment; }) agent.mcp;
    plugins = lib.mapAttrsToList (_: p: {
      package = "${p.opencode.source}";
      inherit (p.opencode) options;
    }) plugins;
    instructions = lib.optional (agent.instructionsFile != null) "${agent.instructionsFile}";
  } cfg.settings;
  configDir = pkgs.linkFarm "office-${o.name}-opencode" ([
    { name = "opencode.json"; path = json.generate "opencode.json" settings; }
  ] ++ lib.mapAttrsToList (id: skill: {
    name = "skills/${id}"; path = skill.source;
  }) agent.skills);
  environment = attrs: lib.concatStrings (lib.mapAttrsToList (key: value:
    "export ${key}=${lib.escapeShellArg value}\n") attrs);
  launcher = (pkgs.writeShellScriptBin "opencode" ''
    ${environment cfg.environment}
    export OPENCODE_CONFIG_DIR=${configDir} OPENCODE_DISABLE_AUTOUPDATE=1
    exec ${lib.getExe cfg.package} "$@"
  '') // { version = lib.getVersion cfg.package; };
  passwordFile = o.secrets.${toString server.passwordSecret}.path or null;
  command = pkgs.writeShellScript "office-${o.name}-opencode" ''
    set -eu
    export PATH=${lib.makeBinPath [ launcher pkgs.coreutils pkgs.bash pkgs.gitMinimal ]}:${lib.escapeShellArg "${config.home.profileDirectory}/bin"}
    ${lib.optionalString (server.stateDir != null) ''
      state=${lib.escapeShellArg server.stateDir}
      export HOME="$state/home" XDG_DATA_HOME="$state/data" XDG_STATE_HOME="$state/state" XDG_CACHE_HOME="$state/cache"
      mkdir -p "$HOME" "$XDG_DATA_HOME" "$XDG_STATE_HOME" "$XDG_CACHE_HOME"
    ''}
    ${environment server.environment}
    password=${lib.escapeShellArg (if passwordFile == null then "/missing" else passwordFile)}
    [[ -f $password && -O $password && $(stat -c %a "$password") =~ ^[46]00$ ]] || {
      echo "OpenCode needs an owner-only password file" >&2; exit 1
    }
    OPENCODE_SERVER_PASSWORD="$(< "$password")"
    test -n "$OPENCODE_SERVER_PASSWORD"
    export OPENCODE_SERVER_PASSWORD
    mkdir -p ${lib.escapeShellArg o.dir}
    cd ${lib.escapeShellArg o.dir}
    exec ${launcher}/bin/opencode serve --hostname ${server.hostname} --port ${toString server.port}
  '';
in {
  options.office.opencode = {
    enable = lib.mkEnableOption "Office OpenCode";
    package = mkOption { type = types.package; default = pkgs.callPackage ../../pkgs/opencode.nix {}; };
    settings = mkOption { type = json.type; default = {}; };
    environment = mkOption { type = types.attrsOf types.str; default = {}; };
    configDir = mkOption { type = types.package; readOnly = true; };
    server = {
      enable = lib.mkEnableOption "an authenticated OpenCode server";
      hostname = mkOption { type = types.enum [ "127.0.0.1" "0.0.0.0" ]; default = "127.0.0.1"; };
      port = mkOption { type = types.port; default = 4096; };
      environment = mkOption { type = types.attrsOf types.str; default = {}; };
      readinessTimeout = mkOption { type = types.ints.between 1 600; default = 30; };
      afterUpgrade = mkOption { type = types.enum [ "hold" "restart" ]; default = "hold"; };
      passwordSecret = mkOption { type = types.nullOr types.str; default = null; };
      stateDir = mkOption { type = types.nullOr types.str; default = null; };
      command = mkOption { type = types.package; readOnly = true; };
    };
  };
  config = lib.mkMerge [
    {
      assertions = [
        {
          assertion = lib.all (key: builtins.match "[A-Za-z_][A-Za-z_0-9]*" key != null)
            (lib.attrNames (cfg.environment // server.environment));
          message = "office.opencode: use valid environment variable names";
        }
        { assertion = !server.enable || !(lib.any (key: lib.elem key [ "OPENCODE_SERVER_PASSWORD" "OPENCODE_SERVER_USERNAME" "OPENCODE_CONFIG_DIR" "OPENCODE_DISABLE_AUTOUPDATE" "HOME" "PATH" ]) (lib.attrNames (cfg.environment // server.environment)));
          message = "office.opencode: reserved server environment variable"; }
        { assertion = server.port > 0; message = "office.opencode.server.port must be positive"; }
        { assertion = !server.enable || cfg.enable; message = "office.opencode.server requires office.opencode.enable"; }
        { assertion = !server.enable || passwordFile != null; message = "set office.opencode.server.passwordSecret to a declared office.secrets name"; }
      ];
    }
    (lib.mkIf cfg.enable {
      office.agent.runtimes = [ "opencode" ];
      office.opencode.configDir = configDir;
      office.tools.opencode = {
        package = launcher;
        bins = [ "opencode" ];
        floors.opencode = "2.5.0";
        provenance = cfg.package.provenance or { source = "nixpkgs"; version = launcher.version; };
      };
      office.manifest.opencodeConfig = "${configDir}";
      office.manifest.agent = expect;
    })
    (lib.mkIf (cfg.enable && server.enable) {
      office.opencode.server.command = command;
      office.services.opencode.afterUpgrade = lib.mkDefault server.afterUpgrade;
      office.services.opencode.unit = "${pkgs.writeText "office-${o.name}-opencode.service" ''
        [Unit]
        Description=OpenCode for office ${o.name}
        StartLimitIntervalSec=30s
        StartLimitBurst=3
        [Service]
        Type=exec
        ExecStart=${command}
        Restart=on-failure
        RestartSec=2s
        UMask=0077
        KillMode=mixed
        TimeoutStopSec=10s
        [Install]
        WantedBy=default.target
      ''}";
      office.manifest.opencode = {
        url = "http://127.0.0.1:${toString server.port}";
        version = launcher.version;
        configDir = "${configDir}";
        inherit passwordFile expect;
        inherit (server) readinessTimeout;
        executable = lib.getExe cfg.package;
      };
    })
  ];
}
