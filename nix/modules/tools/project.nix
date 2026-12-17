{ pkgs }:
let
  pins = builtins.fromJSON (builtins.readFile ./project-pins.json);
  selected = (builtins.fromTOML (builtins.readFile ../../../mise.toml)).tools;
  binary = pname: pin:
    assert pin.version == selected.${pname};
    pkgs.stdenvNoCC.mkDerivation {
      inherit pname;
      inherit (pin) version;
      src = pkgs.fetchurl { inherit (pin) url; sha256 = pin.hash; };
      passthru.provenance = pin;
      nativeBuildInputs = [ pkgs.unzip pkgs.autoPatchelfHook ];
      buildInputs = [ pkgs.stdenv.cc.cc.lib pkgs.zlib ];
      dontUnpack = true;
      dontStrip = true;
      installPhase = if pname == "bun" then ''
        unzip -q "$src"
        install -Dm755 bun-linux-x64/bun "$out/bin/bun"
      '' else ''
        tar xzf "$src"
        install -Dm755 "$(find . -type f -name pnpm -print -quit)" "$out/bin/pnpm"
      '';
      doInstallCheck = true;
      installCheckPhase = ''
        export HOME="$TMPDIR"
        test "$("$out/bin/${pname}" --version)" = "${pin.version}"
      '';
    };
in pkgs.mkShell {
  packages = with pkgs; [
    (binary "bun" pins.bun) (binary "pnpm" pins.pnpm)
    nodejs_26 jq sops age pre-commit git python3
  ];
  passthru.provenance = pins;
}
