# The stock plugin omits this file. Expose just the theme through an
# independently reproducible derivation, not a raw recursive fetch edge.
pkgs: pkgs.runCommand "office-zsh-theme" {} ''
  cp ${pkgs.zsh-fast-syntax-highlighting.src}/share/free_theme.zsh "$out"
''
