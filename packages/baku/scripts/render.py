import os
import sys

import bpy

device, *targets = sys.argv[sys.argv.index("--") + 1:]
prefs = bpy.context.preferences.addons["cycles"].preferences
prefs.compute_device_type = "HIP"
devices = prefs.get_devices_for_type("HIP")
for gpu in devices:
    gpu.use = gpu.type == "HIP" and device.casefold() in gpu.name.casefold()
selected = [gpu.name for gpu in devices if gpu.use]
if not selected:
    raise RuntimeError(f"No Cycles HIP device matching {device!r}")
print("Cycles HIP:", selected, flush=True)

if targets:
    output, *frames = targets
    scene = bpy.context.scene
    scene.render.engine = "CYCLES"
    scene.cycles.device = "GPU"
    scene.render.image_settings.file_format = "PNG"
    if len(frames) == 2:
        first, last = map(int, frames)
        if first > last:
            raise ValueError("First frame must not exceed last frame")
        scene.frame_start = first
        scene.frame_end = last
        scene.frame_step = 1
        scene.render.filepath = os.path.join(output, "frame-####")
        scene.render.use_file_extension = True
        scene.render.use_overwrite = True
        result = bpy.ops.render.render(animation=True)
    else:
        if frames:
            scene.frame_set(int(frames[0]))
        scene.render.filepath = output
        result = bpy.ops.render.render(write_still=True)
    if "FINISHED" not in result:
        raise RuntimeError(f"Render failed: {result}")
