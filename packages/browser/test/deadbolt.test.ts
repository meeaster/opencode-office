import { expect, test } from "bun:test";
import { join } from "node:path";

import browser from "../office.ts";

test("Deadbolt leaves Windows and the vault alone in container mode or when disabled", async () => {
  for (const mode of ["host", "container"] as const) {
    const inputs = {
      office: { dir: "/no-such-office", mode, name: "test", launcher: "office" },
      settings: { deadbolt: mode === "container", browse: true, agent_browser_tools: "core", system_chrome: false },
      entries: () => [],
      host: { timers: { set: () => [], clear: () => [], status: () => [] } },
    };

    expect(await browser.check?.(inputs)).toEqual([]);
    expect(await browser.up?.({ ...inputs, updateExcluded: () => [] })).toBeUndefined();
  }
});

test("Deadbolt setup cannot install in Windows from an isolated office home", () => {
  const script = join(import.meta.dir, "../scripts/deadbolt.py");
  const result = Bun.spawnSync(["/usr/bin/python3", script, "install"], { env: { HOME: "/no-such-office" } });

  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain("WSL user's real home");
});
