owner
sed -i '1s/{ lib, ... }/{ lib, pkgs, ... }/;2i\  office.catalog = [ "bun" ];' office.nix
cp office.nix template
for pair in '7.1.0-beta:7.1.0-rc.2' '7.1.0-rc.2:7.1.0' '7.1.0-rc.2:7.1.0-rc.10' '7.1.0-rc:7.1.0-rc.1' '7.1.0-1:7.1.0-alpha'; do
  version=${pair%:*}
  floor=${pair#*:}
  sed "2i\\  office.tools.probe = { package = pkgs.jq // { version = \"$version\"; }; bins = [ \"jq\" ]; floors.consumer = \"$floor\"; };" template >office.nix
  if build >error 2>&1; then fail "accepted $pair"; fi
  grep -F "consumer needs >= $floor; got $version" error
  pass "prerelease $version below $floor"
done
sed '2i\  office.tools = {\
  probe = { package = pkgs.jq // { version = "7.1.0-rc.10+build"; }; bins = [ "jq" ]; floors.consumer = "7.1.0-rc.2"; };\
  stable = { package = pkgs.bat // { version = "7.1.0"; }; bins = [ "bat" ]; floors.consumer = "7.1.0-rc.2"; };\
};' template >office.nix
build
pass "stable and higher numeric prerelease meet lower floors"
