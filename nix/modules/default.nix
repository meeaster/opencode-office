{ lib, ... }: {
  imports = map (name: ./. + "/${name}")
    (lib.attrNames (lib.filterAttrs (_: kind: kind == "directory") (builtins.readDir ./.)));
}
