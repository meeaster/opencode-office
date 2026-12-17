# Do not infer where an unknown option's operands end. Codex -p is a profile.
app: ''
  prompt=false
  ${if app == "Claude" then "options=true" else ""}
  for arg in "$@"; do
    case "$arg" in
      --) ${if app == "Claude" then "options=false" else "break"} ;;
      --plugin-url|--plugin-url=*|--file|--file=*|--teleport|--teleport=*|--oss|--oss=*|--local-provider|--local-provider=*)
        echo "blocked: ${app} runtime download" >&2; exit 1 ;;
      ${if app == "Hex" then "check-for-updates|" else ""}update|upgrade|install|plugin|plugins|download|pull)
        if ! $prompt; then echo "blocked: ${app} runtime installer" >&2; exit 1; fi ;;
    esac
    prompt=false
    ${if app == "Claude" then ''case "$arg" in -p|--print) prompt=$options ;; esac'' else ""}
  done
''
