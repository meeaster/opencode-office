{ config, lib, pkgs, ... }:
let
  cfg = config.office.shell;
  firewall = import ../../policy/firewall.nix { inherit pkgs; toolchain = false; };
  bundled = "${firewall}/bin/sfw";
  font = pkgs.nerd-fonts.jetbrains-mono;
  hours = config.office.policy.minimumReleaseAgeHours;
  days = builtins.div (hours + 23) 24;
  wrappers = pkgs.runCommand "office-screened-commands" {} ''
    mkdir -p "$out/bin"
    for name in npm npx pnpm pip pip3 uv uvx cargo; do
      ln -s ${pkgs.writeShellScript "office-sfw" ''
        case ''${0##*/} in
          pip|pip3|uv|uvx)
            if [[ $# != 1 || $1 != --version ]]; then
              echo "blocked: runtime pip/uv acquisition; no admitted Python lock" >&2
              exit 1
            fi ;;
        esac
        dir="''${0%/*}"
        rest=":$PATH:"
        while [[ $rest == *":$dir:"* ]]; do
          rest="''${rest%%":$dir:"*}:''${rest#*":$dir:"}"
        done
        rest="''${rest#:}"
        export PATH="''${rest%:}"
        [[ -x ${lib.escapeShellArg cfg.firewallExecutable} ]] || {
          echo "blocked: Socket Firewall executable unavailable" >&2
          exit 1
        }
        exec ${lib.escapeShellArg cfg.firewallExecutable} "''${0##*/}" "$@"
      ''} "$out/bin/$name"
    done
  '';
  choices = [ "git" "zsh-autosuggestions" "zsh-bat" "fast-syntax-highlighting" ];
  use = name: lib.elem name cfg.plugins;
  theme = cfg.theme == "powerlevel10k";
  batPin = rec {
    source = "upstream-release";
    version = "467337613c1c220c0d01d69b19d2892935f43e9f";
    releaseDate = "2024-11-12T21:35:36Z";
    hash = "bbc6feb06254c84bae7560232a96626b63041b5222a55ee271d36bd9299f6c24";
    url = "https://codeload.github.com/fdellwing/zsh-bat/tar.gz/${version}";
  };
  batPlugin = pkgs.fetchurl { inherit (batPin) url; sha256 = batPin.hash; name = "zsh-bat.tar.gz"; };
  custom = pkgs.runCommand "office-zsh-custom" {} (''
    mkdir -p "$out"/{plugins,themes}
  '' + lib.optionalString (use "zsh-bat") ''
    mkdir "$out/plugins/zsh-bat"
    tar xzf ${batPlugin} --strip-components=1 -C "$out/plugins/zsh-bat"
  '' + lib.optionalString (use "zsh-autosuggestions") ''
    ln -s ${pkgs.zsh-autosuggestions}/share/zsh/plugins/zsh-autosuggestions "$out/plugins/"
  '' + lib.optionalString (use "fast-syntax-highlighting") ''
    ln -s ${pkgs.zsh-fast-syntax-highlighting}/share/zsh/plugins/fast-syntax-highlighting "$out/plugins/"
  '' + lib.optionalString theme ''
    ln -s ${pkgs.zsh-powerlevel10k}/share/zsh/themes/powerlevel10k "$out/themes/"
  '');
  line = ''[[ ! -r "$HOME/.local/share/office/init.zsh" ]] || source "$HOME/.local/share/office/init.zsh"'';
in {
  options.office.shell = {
    enable = lib.mkEnableOption "interactive Zsh";
    editZshrc = lib.mkEnableOption "appending the Office source line to the user's .zshrc";
    firewallExecutable = lib.mkOption {
      type = lib.types.nullOr (lib.types.strMatching "/.+");
      default = bundled;
      description = "Socket Firewall executable for interactive wrapping; null disables wrappers.";
    };
    plugins = lib.mkOption { type = lib.types.listOf (lib.types.enum choices); default = choices; };
    theme = lib.mkOption { type = lib.types.enum [ "disabled" "powerlevel10k" ]; default = "powerlevel10k"; };
  };
  config = lib.mkIf cfg.enable {
    assertions = [{
      assertion = lib.unique cfg.plugins == cfg.plugins;
      message = "office.shell.plugins: list each plugin only once";
    }];
    office.machine.manage = true;
    office.tools.bat = lib.mkIf (use "zsh-bat") { bins = [ "bat" ]; floors.shell = "0.26.1"; };
    office.seeds.shell.source = ../../../packages/shell/seed;
    office.manifest.acquisitions.zsh-bat = lib.mkIf (use "zsh-bat") batPin;
    office.manifest.acquisitions.sfw = lib.mkIf (cfg.firewallExecutable == bundled && !config.office.policy.screening)
      firewall.provenance;
    office.manifest.acquisitions.shell-font = lib.mkIf theme { source = "nixpkgs"; inherit (font) version; };
    home.packages = [ pkgs.zsh ] ++ lib.optional theme font;
    home.file.".local/share/office/init.zsh".text = ''
      [[ -o interactive ]] || return 0
      typeset -U path fpath
      path=($path "$HOME/.local/bin" "$HOME/.nix-profile/bin")
      ${lib.optionalString (cfg.firewallExecutable != null) ''
        _office_screen() {
          path=(${wrappers}/bin $path)
          export NPM_CONFIG_MIN_RELEASE_AGE=${toString days}
          export pnpm_config_minimum_release_age=${toString (hours * 60)}
          ${lib.optionalString (hours > 0) ''
            export UV_EXCLUDE_NEWER="${toString hours} hours"
            export PIP_UPLOADED_PRIOR_TO=P${toString days}D
          ''}
        }
        _office_screen
        autoload -Uz add-zsh-hook
        add-zsh-hook precmd _office_screen
        add-zsh-hook chpwd _office_screen
      ''}
      ${lib.optionalString theme ''
        instant=''${XDG_CACHE_HOME:-$HOME/.cache}/p10k-instant-prompt-''${(%):-%n}.zsh
        [[ ! -r $instant ]] || source "$instant"
        unset instant
      ''}
      typeset -g _office_root=${lib.escapeShellArg config.office.dir}
      export ZSH=${pkgs.oh-my-zsh}/share/oh-my-zsh
      ZSH_CUSTOM=${custom}
      ZSH_CACHE_DIR=''${XDG_CACHE_HOME:-$HOME/.cache}/oh-my-zsh
      ZSH_COMPDUMP=$ZSH_CACHE_DIR/zcompdump-''${HOST}-''${ZSH_VERSION}
      mkdir -p "$ZSH_CACHE_DIR/completions"
      DISABLE_AUTO_UPDATE=true
      zstyle ':omz:update' mode disabled
      export GITSTATUS_AUTO_INSTALL=0
      POWERLEVEL9K_CONFIG_FILE=$_office_root/shell/p10k.zsh
      POWERLEVEL9K_DISABLE_CONFIGURATION_WIZARD=true
      FAST_WORK_DIR=''${XDG_CACHE_HOME:-$HOME/.cache}/fast-syntax-highlighting
      ${lib.optionalString (use "fast-syntax-highlighting") ''
        # The plugin fetches its secondary theme when this cache is absent.
        if [[ ! -e $FAST_WORK_DIR/secondary_theme.zsh ]]; then
          mkdir -p "$FAST_WORK_DIR" && command cat ${import ../../lib/zsh-theme.nix pkgs} > "$FAST_WORK_DIR/secondary_theme.zsh" || return 1
        fi
      ''}
      plugins=(${lib.concatStringsSep " " cfg.plugins})
      ZSH_THEME=${lib.escapeShellArg (lib.optionalString theme "powerlevel10k/powerlevel10k")}
      source "$ZSH/oh-my-zsh.sh"
      [[ -n $ZSH_THEME && -r $POWERLEVEL9K_CONFIG_FILE ]] && source "$POWERLEVEL9K_CONFIG_FILE"
      (( $+commands[wslview] )) && export BROWSER=wslview
      [[ -r $_office_root/shell/interactive.zsh ]] && source "$_office_root/shell/interactive.zsh"
      ${lib.optionalString (cfg.firewallExecutable != null) "_office_screen"}
      unset _office_root
    '';
    home.activation.officeShell = lib.hm.dag.entryAfter [ "linkGeneration" ] (if cfg.editZshrc then ''
      rc="''${ZDOTDIR:-$HOME}/.zshrc"
      line=${lib.escapeShellArg line}
      if [[ -L "$rc" || ( -e "$rc" && ! -f "$rc" ) ]]; then
        echo "Office won't edit $rc; add manually: $line" >&2
      elif ! ${pkgs.gnugrep}/bin/grep -Fqx -- "$line" "$rc" 2>/dev/null; then
        run ${pkgs.bash}/bin/bash -c 'printf "\n%s\n" "$1" >> "$2"' -- "$line" "$rc"
      fi
    '' else ''
      echo ${lib.escapeShellArg "To load Office in Zsh, add: ${line}"}
    '');
  };
}
