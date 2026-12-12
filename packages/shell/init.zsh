typeset -g _office_shell=${${(%):-%x}:A:h:h:h:h}
typeset -g _office_shell_settings=$_office_shell/.office/data/shell/settings.zsh
typeset -g _office_shell_env=${OFFICE_MACHINE_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/office}/env.sh
typeset -g _office_shell_release=${OFFICE_SHELL_DIR:-$HOME/.local/share/office/shell}/current

_office_shell_env_last() {
  [[ -r $_office_shell_env ]] && source $_office_shell_env
}

[[ -r $_office_shell_settings ]] && source $_office_shell_settings
if [[ -n $ZSH_THEME && -r $_office_shell_release/release.json ]]; then
  # Powerlevel10k's instant prompt. Anything that reads input (a password prompt, a y/n question)
  # goes above this; everything else below.
  if [[ -r ${XDG_CACHE_HOME:-$HOME/.cache}/p10k-instant-prompt-${(%):-%n}.zsh ]]; then
    source ${XDG_CACHE_HOME:-$HOME/.cache}/p10k-instant-prompt-${(%):-%n}.zsh
  fi
fi

typeset -U path fpath

# mise itself, and the office's environment before mise activates: `mise activate` writes into its
# shell function whichever mise comes first on PATH, and that must be the office's wrapper, which
# runs mise's installs through Socket Firewall.
path=("$HOME/.local/bin" $path)
_office_shell_env_last

# mise, activated here once (not through Oh My Zsh's mise plugin), before the plugins load: zsh-bat
# looks for bat, a tool mise installs, when it loads.
(( $+commands[mise] && ! $+functions[mise] )) && eval "$(mise activate zsh)"

if [[ -r $_office_shell_settings && -r $_office_shell_release/release.json ]]; then
  # Oh My Zsh from the release, which is read-only: its caches go to the cache folder, and its
  # updater is off, since the release changes only through mise run shell:install.
  export ZSH=$_office_shell_release/ohmyzsh
  ZSH_CUSTOM=$ZSH/custom
  ZSH_CACHE_DIR=${XDG_CACHE_HOME:-$HOME/.cache}/oh-my-zsh
  ZSH_COMPDUMP=$ZSH_CACHE_DIR/zcompdump-${HOST}-${ZSH_VERSION}
  [[ -d $ZSH_CACHE_DIR/completions ]] || mkdir -p $ZSH_CACHE_DIR/completions
  DISABLE_AUTO_UPDATE=true
  zstyle ':omz:update' mode disabled

  export GITSTATUS_AUTO_INSTALL=0
  POWERLEVEL9K_CONFIG_FILE=$_office_shell/shell/p10k.zsh

  # Preload the theme so highlighting never fetches it on startup.
  FAST_WORK_DIR=${XDG_CACHE_HOME:-$HOME/.cache}/fast-syntax-highlighting
  if (( ${plugins[(I)fast-syntax-highlighting]} )) && [[ ! -e $FAST_WORK_DIR/secondary_theme.zsh ]]; then
    if ! (mkdir -p "$FAST_WORK_DIR" && command cat "$ZSH_CUSTOM/plugins/fast-syntax-highlighting/share/free_theme.zsh" > "$FAST_WORK_DIR/secondary_theme.zsh"); then
      plugins=(${plugins:#fast-syntax-highlighting})
    fi
  fi

  source $ZSH/oh-my-zsh.sh

  [[ -n $ZSH_THEME && -r $_office_shell/shell/p10k.zsh ]] && source $_office_shell/shell/p10k.zsh
else
  # No release yet: a plain shell with mise and the office's environment, and how to get the rest.
  print -ru2 -- "office shell: no release in $_office_shell_release; run: mise run shell:install"
fi

# WSL: open links in the Windows browser.
(( $+commands[wslview] )) && export BROWSER=wslview

[[ -r $_office_shell/shell/interactive.zsh ]] && source $_office_shell/shell/interactive.zsh

# The office's environment last, and again after mise's own hooks whenever they change PATH (on cd,
# or when a mise.toml changes), so the Socket Firewall wrappers stay ahead of mise's tool folders.
_office_shell_env_last
autoload -Uz add-zsh-hook
add-zsh-hook precmd _office_shell_env_last
add-zsh-hook chpwd _office_shell_env_last

unset _office_shell _office_shell_release _office_shell_settings
