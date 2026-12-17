set -euo pipefail
ba=$1
export BAKU_RUNTIME_DIR
BAKU_RUNTIME_DIR=$(mktemp -d /tmp/baku-probe.XXXXXXXX)
probe() { "$ba" --session probe "$@"; }
cleanup() {
  probe session.shutdown >/dev/null 2>&1 || :
  rm -rf -- "$BAKU_RUNTIME_DIR"
}
trap cleanup EXIT
probe script --root "$BAKU_RUNTIME_DIR" --params "{\"output\":\"$BAKU_RUNTIME_DIR/probe.png\"}" - <<'JS' > "$BAKU_RUNTIME_DIR/result"
await ba.session.reset({width:64,height:64,fps:24});
C.scene.render.engine='CYCLES';
bpy.ops.mesh.primitive_cube_add({});
bpy.ops.object.camera_add({location:[0,0,6]});
C.scene.camera=C.active_object;
const frame=await ba.render.frame({path:params.output,device:'GPU',samples:1,attach:'none'});
return frame.device;
JS
if ! grep -Eq '"result":[[:space:]]*"HIP"' "$BAKU_RUNTIME_DIR/result" || [[ ! -s $BAKU_RUNTIME_DIR/probe.png ]]; then
  echo "Baku: Cycles did not render with HIP; check the AMD driver" >&2
  exit 1
fi
