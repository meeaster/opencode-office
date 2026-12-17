source /src/nix/modules/tools/admit.bash
owner
sed -i '$i\  office.baku.enable = true;\n  office.opencode.enable = true;' office.nix
commit cpu
activate
ba --version | grep 'ba 0.6.1'
export BAKU_RUNTIME_DIR=/tmp/cpu
trap 'ba session.shutdown >/dev/null 2>&1 || :' EXIT
ba script --root "$HOME" - <<'JS' >result
await ba.session.reset({width:64,height:64,fps:24});
C.scene.render.engine='CYCLES';
bpy.ops.mesh.primitive_cube_add({});
bpy.ops.object.camera_add({location:[0,0,6]});
C.scene.camera=C.active_object;
return (await ba.render.frame({path:'cpu.png',device:'CPU',samples:1,attach:'none'})).device;
JS
jq -e .result result
jq -e '.result == "CPU"' result
test -s cpu.png
rm cpu.png result
ba session.shutdown
trap - EXIT
pass "Baku Linux Cycles CPU rendered"
cat >"$HOME/device" <<'SCRIPT'
#!/usr/bin/env bash
set -eu
if [[ $3 == session.shutdown ]]; then exit; fi
[[ $3 == script && $4 == --root && $5 == "$BAKU_RUNTIME_DIR" ]]
grep -q "device:'GPU'"
echo fake >"$BAKU_RUNTIME_DIR/probe.png"
printf '{"result":"%s"}\n' "$DEVICE"
SCRIPT
chmod +x "$HOME/device"
if DEVICE=CPU bash /src/nix/modules/baku/probe.sh "$HOME/device"; then fail "accepted CPU"; fi
DEVICE=HIP bash /src/nix/modules/baku/probe.sh "$HOME/device"
pass "HIP probe requires the device and output against a fixture"
before=$(readlink -f "$(command -v ba)")
sed -i '$i\  office.baku.wslHip = true;' office.nix
commit hip
gen=$(build)
if "$gen/activate" >"$HOME/hip.log" 2>&1; then fail "activated without GPU"; fi
grep 'WSL2 /dev/dxg' "$HOME/hip.log"
test "$before" = "$(readlink -f "$(command -v ba)")"
pass "built private ROCm and refused GPU switch before replacing ba"
sed -i 's/wslHip = true/windowsBlender = true/' office.nix
commit windows
activate
if office-baku-render install 2>"$HOME/windows.log"; then fail "Windows setup without WSL"; fi
grep "Windows Blender requires WSL interop" "$HOME/windows.log"
pass "verified pinned Windows Blender archive and missing Windows host diagnostic"
