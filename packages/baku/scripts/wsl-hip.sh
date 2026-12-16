#!/bin/bash
set -euo pipefail
fail() { echo "Baku WSL HIP: $*" >&2; exit 1; }

action=$1
link=$HOME/.local/bin/ba
upstream=${XDG_DATA_HOME:-$HOME/.local/share}/baku/current/bin/ba
data=$PWD/.office/data/baku
runtime=$data/rocm-7.2.4-dxg-1.2.2
scripts=$(dirname "$0")

if [[ $2 == off ]]; then
  if [[ -L $link && $(readlink "$link") == "$runtime/ba" ]]; then
    [[ $action == install ]] || fail "Run office up to restore the standard ba link"
    [[ -x $upstream ]] || fail "Missing $upstream"
    ln -sfn "$upstream" "$link"
  fi
  exit 0
fi

[[ $(uname -m) == x86_64 && -c /dev/dxg ]] || fail "Requires x86-64 WSL2 with /dev/dxg and a supported AMD Windows driver"
[[ -L $link && ( $(readlink "$link") == "$runtime/ba" || $(readlink "$link") == "$upstream" ) ]] ||
  fail "Expected the standard Baku installer link at $link"
[[ -x $upstream ]] || fail "Missing $upstream"

if [[ $action == check ]]; then
  if [[ ! $link -ef $runtime/ba || ! -x $link ]] || ! cmp -s "$scripts/ba-hip.sh" "$runtime/ba"; then
    fail "Launcher missing or out of date; run office up"
  fi
  devices=$(HSA_ENABLE_DXG_DETECTION=1 LD_LIBRARY_PATH="$runtime/opt/rocm-7.2.4/lib:$runtime/opt/rocm/lib:/usr/lib/wsl/lib" \
    "$runtime/opt/rocm-7.2.4/bin/rocminfo" | awk '$1 == "Name:" && $2 ~ /^gfx[0-9]/ { print $2 }')
  [[ -n $devices ]] ||
    fail "No Radeon GPU detected; check the WSL driver and run office up"
  echo "Baku WSL HIP: ${devices//$'\n'/, }"
  exit 0
fi

mkdir -p "$data"
stage=$(mktemp -d "$data/.hip.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
if [[ ! -d $runtime ]]; then
  mkdir "$stage/runtime"
  while read -r digest url; do
    curl -fsSL "$url" -o "$stage/package.deb"
    echo "$digest  $stage/package.deb" | sha256sum -c --status || fail "Checksum mismatch for $url"
    dpkg-deb -x "$stage/package.deb" "$stage/runtime"
  done < "$scripts/hip.sha256"
  mv "$stage/runtime" "$runtime"
fi
install -m 755 "$scripts/ba-hip.sh" "$runtime/ba.new"
# A driver can enumerate a Radeon yet fail on the first kernel. Exercise Cycles before activation.
export BAKU_RUNTIME_DIR
BAKU_RUNTIME_DIR=$(mktemp -d /tmp/baku-hip.XXXXXXXX)
probe() { "$runtime/ba.new" --session probe "$@"; }
cleanup() {
  probe session.shutdown >/dev/null 2>&1 || true
  rm -rf -- "$BAKU_RUNTIME_DIR" "$stage"
}
trap cleanup EXIT
probe script --root "$stage" --params "{\"output\":\"$BAKU_RUNTIME_DIR/probe.png\"}" - <<'JS' > "$stage/result" || { cat "$stage/result" >&2; exit 1; }
await ba.session.reset({width:64,height:64,fps:24});
C.scene.render.engine='CYCLES';
bpy.ops.mesh.primitive_cube_add({});
bpy.ops.object.camera_add({location:[0,0,6]});
C.scene.camera=C.active_object;
const frame=await ba.render.frame({path:params.output,device:'GPU',samples:1,attach:'none'});
return frame.device;
JS
grep -Eq '"result":[[:space:]]*"HIP"' "$stage/result" || fail "Cycles did not report HIP"
cleanup
trap - EXIT
mv -f "$runtime/ba.new" "$runtime/ba"
ln -sfn "$runtime/ba" "$link"
echo "Baku WSL HIP: verified Cycles render with ROCm 7.2.4"
