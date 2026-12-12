import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import type { AppliedSettings } from "@office/core/sdk/applied-settings";
import { appliedSettingsPath } from "@office/core/sdk/applied-settings";
import { readSelection } from "../plugin/settings.ts";

test("executor_app defaults to false even with Executor selected; opencode_mcp overrides the direct route's default", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chatgpt-route-"));

  mkdirSync(join(dir, ".office/runtime"), { recursive: true });

  const route = async (settings: { executor_app?: boolean; opencode_mcp?: boolean }, executor: boolean) => {
    const own = { "chatgpt-apps": settings } satisfies Record<string, AppliedSettings>;
    const packages = executor ? { ...own, executor: {} } : own;
    writeFileSync(join(dir, appliedSettingsPath), JSON.stringify({ packages }));
    const { executor: viaExecutor, direct } = await Effect.runPromise(readSelection(dir));

    return { viaExecutor, direct };
  };

  try {
    expect(await route({}, true)).toEqual({ viaExecutor: false, direct: true });
    expect(await route({}, false)).toEqual({ viaExecutor: false, direct: true });
    expect(await route({ executor_app: true }, true)).toEqual({ viaExecutor: true, direct: false });
    expect(await route({ executor_app: false }, true)).toEqual({ viaExecutor: false, direct: true });
    expect(await route({ executor_app: false }, false)).toEqual({ viaExecutor: false, direct: true });
    expect(await route({ executor_app: true, opencode_mcp: true }, true)).toEqual({ viaExecutor: true, direct: true });
    expect(await route({ opencode_mcp: false }, false)).toEqual({ viaExecutor: false, direct: false });
  } finally {
    rmSync(dir, { recursive: true });
  }
});
