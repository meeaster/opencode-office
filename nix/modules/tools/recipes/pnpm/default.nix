pkgs: ''
  "$pf" --set-interpreter ${pkgs.stdenv.cc.bintools.dynamicLinker} \
    --set-rpath ${pkgs.stdenv.cc.cc.lib}/lib:${pkgs.glibc}/lib "$bin"
''
