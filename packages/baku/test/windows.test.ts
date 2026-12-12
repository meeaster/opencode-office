import { test } from "bun:test";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

test("Windows Blender release selection, checksum and HIP activation", () => {
  execFileSync("/usr/bin/python3", ["-IB", join(import.meta.dir, "test_windows.py")]);
});
