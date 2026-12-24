{ config, lib, pkgs, ... }:
let
  inherit (lib) mkOption types;
  o = config.office;
  inherit (o) agent;
  cfg = o.opencode;
  inherit (o.tools.opencode) package;
  inherit (cfg) server;
  json = pkgs.formats.json {};
  plugins = lib.filterAttrs (_: p: p.opencode != null) agent.plugins;
  expect = {
    skills = lib.attrNames agent.skills;
    mcp = lib.attrNames agent.mcp;
    plugins = lib.attrNames plugins;
  };
  settings = lib.recursiveUpdate {
    mcp.servers = lib.mapAttrs (_: m: {
      type = "local"; command = m.launch;
    } // lib.optionalAttrs (m.environment != {}) { inherit (m) environment; }) agent.mcp;
    plugins = lib.mapAttrsToList (_: p: {
      package = "${p.opencode.source}";
      inherit (p.opencode) options;
    }) plugins;
    instructions = lib.optional (agent.instructionsFile != null) "${agent.instructionsFile}";
  } cfg.settings // lib.optionalAttrs (cfg.projectConfig && agent.skills != {}) {
    skills = [ "${skillDir}" ] ++ (cfg.settings.skills or []);
  };
  skillDir = pkgs.linkFarm "office-${o.name}-skills"
    (lib.mapAttrsToList (id: skill: { name = id; path = skill.source; }) agent.skills);
  configDir = pkgs.linkFarm "office-${o.name}-opencode" ([
    { name = "opencode.json"; path = json.generate "opencode.json" settings; }
    { name = "skills"; path = skillDir; }
  ] ++ lib.optional (server.enable && !cfg.projectConfig && cfg.bundles != {}) {
    # The approved config must outlive its generation, including assets linked from applied/.
    name = "office-plugins.json"; path = cfg.pluginPlan;
  });
  environment = attrs: lib.concatStrings (lib.mapAttrsToList (key: value:
    "export ${key}=${lib.escapeShellArg value}\n") attrs);
  runtimeConfig = "${o.stateDir}/opencode-config";
  activeConfig = if server.enable then runtimeConfig else toString configDir;
  launcher = (pkgs.writeShellScriptBin "opencode" ''
    ${environment cfg.environment}
    ${if cfg.projectConfig then ''
      unset OPENCODE_CONFIG_DIR
      export OPENCODE_CONFIG=${lib.escapeShellArg "${runtimeConfig}/opencode.json"}
    '' else "export OPENCODE_CONFIG_DIR=${lib.escapeShellArg activeConfig}"}
    export OPENCODE_DISABLE_AUTOUPDATE=1
    # Bun extracts Parcel's native watcher at runtime, outside ELF fixup.
    export LD_LIBRARY_PATH="${pkgs.stdenv.cc.cc.lib}/lib''${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
    exec ${lib.getExe package} "$@"
  '') // { version = lib.getVersion package; };
  passwordFile = o.secrets.${toString server.passwordSecret}.path or null;
  privateNames = lib.attrNames server.secretEnv ++ lib.attrNames server.envCommands;
  command = pkgs.writeShellScript "office-${o.name}-opencode" ''
    set -eu
    export PATH=${lib.makeBinPath [ launcher pkgs.coreutils pkgs.bash pkgs.gitMinimal ]}:${lib.escapeShellArg "${config.home.profileDirectory}/bin"}:/usr/bin:/bin
    ${lib.optionalString (server.stateDir != null) ''
      state=${lib.escapeShellArg server.stateDir}
      export XDG_CONFIG_HOME="$state/config" HOME="$state/home" XDG_DATA_HOME="$state/data" XDG_STATE_HOME="$state/state" XDG_CACHE_HOME="$state/cache"
      mkdir -p "$HOME" "$XDG_DATA_HOME" "$XDG_STATE_HOME" "$XDG_CACHE_HOME"
    ''}
    ${environment server.environment}
    ${lib.optionalString (cfg.environment ? XDG_CONFIG_HOME) (environment { inherit (cfg.environment) XDG_CONFIG_HOME; })}
    mkdir -p ${lib.escapeShellArg o.dir}
    cd ${lib.escapeShellArg o.dir}
    ${lib.concatStrings (lib.mapAttrsToList (key: script: ''
      if value=$( ( ${script}
      ) 2>/dev/null ); then
        export ${key}="$value"
      else
        unset ${key}
        echo "could not set ${key} from command (output withheld)" >&2
      fi
      unset value
    '') server.envCommands)}
    ${lib.concatStrings (lib.mapAttrsToList (key: id: ''
      file=${lib.escapeShellArg (o.secrets.${id}.path or "/missing")}
      [[ -f $file && -s $file && -O $file && $(stat -c %a "$file") =~ ^[46]00$ ]] || {
        echo "OpenCode needs a private file for ${key}" >&2; exit 1
      }
      export ${key}="$(< "$file")"
    '') server.secretEnv)}
    password=${lib.escapeShellArg (if passwordFile == null then "/missing" else passwordFile)}
    [[ -f $password && -O $password && $(stat -c %a "$password") =~ ^[46]00$ ]] || {
      echo "OpenCode needs an owner-only password file" >&2; exit 1
    }
    OPENCODE_SERVER_PASSWORD="$(< "$password")"
    test -n "$OPENCODE_SERVER_PASSWORD"
    export OPENCODE_SERVER_PASSWORD
    # Service mode reads its credential from XDG config, ignoring the environment.
    config=${if cfg.projectConfig then ''"''${XDG_CONFIG_HOME:-$HOME/.config}/opencode"'' else lib.escapeShellArg runtimeConfig}
    service="$config/service.json"
    ${if cfg.projectConfig then ''
      [[ -f $service && ! -L $service && -O $service && $(stat -c %a "$service") =~ ^[46]00$ ]] &&
        ${lib.getExe pkgs.jq} -es 'length == 1 and (.[0] |
          (.remote | not) and (.disabled | not) and .password == env.OPENCODE_SERVER_PASSWORD
        )' "$service" >/dev/null 2>&1 || {
          echo "OpenCode needs an owner-only local service.json with the configured password" >&2; exit 1
        }
    '' else ''
      mkdir -p "$config"
      ln -sfnT ${configDir}/opencode.json "$config/opencode.json"
      ln -sfnT ${configDir}/skills "$config/skills"
      source=/dev/null
      if [[ -e $service || -L $service ]]; then
        [[ -f $service && ! -L $service && -O $service && -s $service ]] || exit 1
        source=$service
      fi
      temp=$(mktemp "$config/.service.XXXXXXXX")
      trap 'rm -f "$temp"' EXIT
      ${lib.getExe pkgs.jq} -es --arg host ${server.hostname} --argjson port ${toString server.port} '
        (if length == 0 then {} elif length == 1 then .[0] else error("multiple documents") end)
        | select(type == "object" and (.remote | not))
        | .password = env.OPENCODE_SERVER_PASSWORD | .hostname = $host | .port = $port | .disabled = false
      ' "$source" >"$temp" 2>/dev/null || {
        echo "OpenCode needs valid local service configuration with remote access off" >&2; exit 1
      }
      mv -fT "$temp" "$service"
      trap - EXIT
    ''}
    exec ${launcher}/bin/opencode serve --service --hostname ${server.hostname} --port ${toString server.port}
  '';
in {
  imports = [ ./delivery.nix ];
  options.office.opencode = {
    enable = lib.mkEnableOption "Office OpenCode";
    windowsDesktop = lib.mkEnableOption "Windows Desktop management from WSL";
    package = mkOption { type = types.package; default = pkgs.callPackage ../../pkgs/opencode.nix {}; };
    settings = mkOption { type = json.type; default = {}; };
    environment = mkOption { type = types.attrsOf types.str; default = {}; };
    projectConfig = lib.mkEnableOption "workspace .opencode discovery instead of a global generation override";
    configDir = mkOption { type = types.package; readOnly = true; };
    server = {
      enable = lib.mkEnableOption "an authenticated OpenCode server";
      hostname = mkOption { type = types.enum [ "127.0.0.1" "0.0.0.0" ]; default = "127.0.0.1"; };
      port = mkOption { type = types.port; default = 4096; };
      environment = mkOption { type = types.attrsOf types.str; default = {}; };
      readinessTimeout = mkOption { type = types.ints.between 1 600; default = 30; };
      secretEnv = mkOption { type = types.attrsOf types.str; default = {}; };
      envCommands = mkOption { type = types.attrsOf types.str; default = {}; };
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
        { assertion = !server.enable || (
            lib.all (id: o.secrets ? ${id}) (lib.attrValues server.secretEnv)
            && lib.length privateNames == lib.length (lib.unique privateNames)
            && lib.all (key: builtins.match "[A-Za-z_][A-Za-z_0-9]*" key != null
              && builtins.match "(OPENCODE|OFFICE|XDG|SOPS|LD)_.*" key == null
              && !(lib.elem key ([ "PATH" "HOME" "SHELL" "ENV" "BASH_ENV" "ZDOTDIR" "IFS" "TMPDIR" "value" "file" "password" ]
                ++ lib.attrNames (cfg.environment // server.environment)))) privateNames);
          message = "office.opencode.server: use declared secrets and distinct, non-reserved secretEnv and envCommands keys"; }
        { assertion = !server.enable || !(lib.any (key: lib.elem key [ "OPENCODE_SERVER_PASSWORD" "OPENCODE_SERVER_USERNAME" "OPENCODE_CONFIG_DIR" "OPENCODE_CONFIG" "OPENCODE_DISABLE_AUTOUPDATE" "HOME" "PATH" ]) (lib.attrNames (cfg.environment // server.environment)));
          message = "office.opencode: reserved server environment variable"; }
        { assertion = server.port > 0; message = "office.opencode.server.port must be positive"; }
        { assertion = !cfg.windowsDesktop || (cfg.enable && o.windows.enable); message = "office.opencode.windowsDesktop requires office.opencode.enable and office.windows.enable"; }
        { assertion = !server.enable || cfg.enable; message = "office.opencode.server requires office.opencode.enable"; }
        { assertion = !server.enable || passwordFile != null; message = "set office.opencode.server.passwordSecret to a declared office.secrets name"; }
      ];
    }
    (lib.mkIf cfg.enable {
      office.agent.runtimes = [ "opencode" ];
      office.desktop.pages.opencode = lib.mkIf (o.desktop.enable) ../../../packages/opencode/desktop/ui;
      office.desktop.apis.opencode = lib.mkIf o.desktop.enable (import ./desktop.nix {
        inherit pkgs lib server passwordFile;
        inherit package;
        systemd = o.desktop.systemd;
      });
      office.opencode.configDir = configDir;
      home.activation.officeOpenCodeConfig = lib.mkIf cfg.projectConfig
        (lib.hm.dag.entryBetween [ "linkGeneration" ] [ "officePlugins" ] ''
          run mkdir -p ${lib.escapeShellArg runtimeConfig}
          run ln -sfnT ${configDir}/opencode.json ${lib.escapeShellArg "${runtimeConfig}/opencode.json"}
        '');
      office.tools.opencode = {
        stock = cfg.package;
        exposed = launcher;
        bins = [ "opencode" ];
        floors.opencode = "2.5.0";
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
        SuccessExitStatus=143
        UMask=0077
        KillMode=mixed
        TimeoutStopSec=10s
        [Install]
        WantedBy=default.target
      ''}";
      office.manifest.opencode = {
        url = "http://127.0.0.1:${toString server.port}";
        version = launcher.version;
        configDir = if cfg.projectConfig then "${o.dir}/.opencode" else runtimeConfig;
        configSource = lib.mkIf (!cfg.projectConfig) "${configDir}/opencode.json";
        directory = o.dir;
        inherit passwordFile expect;
        inherit (server) readinessTimeout;
        executable = lib.getExe package;
      };
    })
  ];
}
