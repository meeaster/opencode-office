{ pkgs, lib, blood, wslGpu }:
let
  libraries = with pkgs; [
    wayland libxcb libxkbcommon fontconfig harfbuzz freetype fribidi icu
    libGLU libglvnd cairo libpng libexif ffmpeg_8 zlib wgpu-native vulkan-loader
  ];
  # Blood sanitizes the compiler environment. Supply the include and library
  # paths on the command line, including paths normally added by pkg-config.
  cc = pkgs.runCommand "bloodshot-cc" {
    nativeBuildInputs = [ pkgs.pkg-config pkgs.makeWrapper ];
    buildInputs = libraries;
  } ''
    flags=$(pkg-config --cflags --libs harfbuzz freetype2 fontconfig cairo icu-uc libpng \
      libexif libavformat libavcodec libavutil libswscale xkbcommon wayland-client xcb xcb-randr glu fribidi zlib)
    makeWrapper ${pkgs.clang}/bin/clang "$out/bin/clang" \
      --add-flags "-Qunused-arguments ${lib.concatMapStringsSep " " (p: "-I${lib.getDev p}/include") libraries} -L${pkgs.wgpu-native}/lib -L${pkgs.icu}/lib $flags"
  '';
in pkgs.writeShellApplication {
  name = "bloodshot-run";
  runtimeInputs = with pkgs; [
    blood clang lld shaderc bash coreutils findutils gawk gnugrep gnused util-linux
  ];
  text = ''
    if [[ $# == 0 || ! -f scripts/lib/build.sh || ! -f workspace.blood ]]; then
      echo 'From a bloodshot-new workspace: bloodshot-run FILM [film options]' >&2
      exit 2
    fi
    ROOT=$PWD
    export BLOOD_CC=${cc}/bin/clang
    export BLOOD_BIN=${blood}/bin/blood
    export BLOOD_STD_STORE=${blood}/share/blood/${blood.version}/std-store
    # Use the project's film lookup and incremental build, just like scripts/bloodshot.
    export cmd=render
    # shellcheck disable=SC1091
    source "$ROOT/scripts/lib/env.sh"
    # shellcheck disable=SC1091
    source "$ROOT/scripts/lib/build.sh"
    build_if_needed "$1"
    shift
    libs=${lib.makeLibraryPath ([ pkgs.glibc ] ++ libraries)}
    ${lib.optionalString wslGpu ''
      if [[ -c /dev/dxg && -r /usr/share/vulkan/icd.d/dzn_icd.json ]]; then
        export VK_DRIVER_FILES="''${VK_DRIVER_FILES:-/usr/share/vulkan/icd.d/dzn_icd.json}"
        libs="$libs:/usr/lib/wsl/lib:/usr/lib/x86_64-linux-gnu"
      fi
    ''}
    export LD_LIBRARY_PATH="$libs''${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
    exec "''${EXAMPLE_BIN:?missing film}" "$@"
  '';
}
