# Nix's versionAtLeast treats most prerelease suffixes as newer than stable.
# Keep native comparison for non-semver packages and abbreviated numeric floors.
lib: actual: floor:
let
  parse = version:
    let parts = builtins.match "([0-9]+(\\.[0-9]+)*)(-([0-9A-Za-z.-]+))?(\\+[0-9A-Za-z.-]+)?" version;
    in if parts == null then null else {
      core = builtins.elemAt parts 0;
      pre = builtins.elemAt parts 3;
    };
  a = parse actual;
  b = parse floor;
  less = x: y:
    let numeric = s: builtins.match "[0-9]+" s != null;
    in if numeric x != numeric y then numeric x
       else if numeric x && builtins.stringLength x != builtins.stringLength y
       then builtins.stringLength x < builtins.stringLength y
       else x < y;
  ids = lib.splitString ".";
  order = builtins.compareVersions a.core b.core;
in if a == null || b == null then lib.versionAtLeast actual floor
   else if order != 0 then order > 0
   else if a.pre == null then true
   else b.pre != null && !(lib.lists.compareLists (x: y:
      if x == y then 0 else if less x y then -1 else 1) (ids a.pre) (ids b.pre) < 0)
