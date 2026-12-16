import { expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("ba scopes HIP to the launched process outside the office and disabling restores only its own link", () => {
  const home = mkdtempSync(join(tmpdir(), "hip home-"));
  try {
    const office = join(home, "project");
    const bin = join(home, ".local/bin");
    const current = join(home, "data/baku/current/bin");
    const runtime = join(office, ".office/data/baku/rocm-7.2.4-dxg-1.2.2");
    for (const dir of [bin, current, runtime]) {
      mkdirSync(dir, { recursive: true });
    }
    const upstream = join(current, "ba");
    const link = join(bin, "ba");
    const launcher = join(runtime, "ba");
    const env = { HOME: home, XDG_DATA_HOME: join(home, "data"), LD_LIBRARY_PATH: "/existing", PATH: "/usr/bin:/bin" };
    writeFileSync(upstream, '#!/bin/sh\nprintf "%s\\n" "$BAKU_GPU" "$BAKU_CYCLES_DEVICE" "$HSA_ENABLE_DXG_DETECTION" "$LD_LIBRARY_PATH" "$@"\n', { mode: 0o755 });
    copyFileSync(join(import.meta.dir, "../scripts/ba-hip.sh"), launcher);
    symlinkSync(launcher, link);
    const output = execFileSync("/bin/bash", [link, "render.frame", "my file.png"], { env, cwd: home, encoding: "utf8" });
    expect(output.split("\n")).toEqual(["1", "HIP", "1", `${runtime}/opt/rocm-7.2.4/lib:${runtime}/opt/rocm/lib:/usr/lib/wsl/lib:/existing`, "render.frame", "my file.png", ""]);
    const off = (action: string) => spawnSync("/bin/bash", [join(import.meta.dir, "../scripts/wsl-hip.sh"), action, "off"], { env, cwd: office });
    expect(off("check").status).toBe(1);
    expect(readlinkSync(link)).toBe(launcher);
    expect(off("install").status).toBe(0);
    expect(readlinkSync(link)).toBe(upstream);
    rmSync(link);
    const other = join(home, "other");
    writeFileSync(other, "owner");
    symlinkSync(other, link);
    expect(off("install").status).toBe(0);
    expect(readlinkSync(link)).toBe(other);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
