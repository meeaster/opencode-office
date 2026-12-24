pkgs: ''
  "$pf" --set-interpreter ${pkgs.stdenv.cc.bintools.dynamicLinker} \
    --set-rpath ${pkgs.zlib}/lib "$bin"
''
