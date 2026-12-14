import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { upgradeFixture } from "./opencode-upgrade.fixture.ts";

test("a failed upgrade fails the job, and missing sfw never falls back to a raw upgrade", async () => {
  await using f = await upgradeFixture();
  const { managed, result, calls, write, root } = f;
  await managed();
  write("fail-open", "");
  const open = await result();

  expect(open).toMatchObject({ code: 1, error: expect.stringContaining("OpenCode update failed") });
  expect(calls()).toEqual(["screened", "opencode upgrade"]);

  rmSync(join(root, "data/office/host-tools/bin/sfw"));
  const unavailable = await result();

  expect(unavailable).toMatchObject({ code: 1, error: expect.stringContaining("not upgraded without screening") });
  expect(calls()).toEqual(["screened", "opencode upgrade"]);
}, 60_000);

test("a stopped office or an unregistered listener runs no upgrade", async () => {
  await using f = await upgradeFixture();
  const { managed, state, result, calls, write, root } = f;
  await managed();
  state(2200, "2.3.1", false);
  expect(await result()).toMatchObject({ code: 0, out: expect.stringContaining("OpenCode is stopped") });

  state(2200, "2.3.1");
  rmSync(join(root, "home/.local/share/office/studio/managed-opencode.wanted"));
  expect(await result()).toMatchObject({ code: 0, out: expect.stringContaining("OpenCode is stopped") });

  write("home/.local/share/office/studio/managed-opencode.wanted", "");
  rmSync(join(root, "state/opencode/service.json"));
  expect(await result()).toMatchObject({ code: 1, error: expect.stringContaining("cannot verify the registered OpenCode listener") });

  expect(calls()).toEqual([]);
}, 60_000);
