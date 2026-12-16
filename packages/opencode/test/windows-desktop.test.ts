// The windows_desktop setting: what up and check do with the delivered script's answers.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect, Predicate, Schema } from "effect";

import { failureOf, run } from "../../../test/support/effect.ts";
import { Settings } from "../settings.ts";
import definition from "../office.ts";
import { fakeMachine } from "../../../test/support/host-machine.ts";

const scratch: Array<string> = [];

afterEach(() => {
  for (const dir of scratch.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** An office whose delivered script is `body`, a stand-in for Windows that records its command in `calls`. */
function office(body: string) {
  const dir = mkdtempSync(join(tmpdir(), "opencode-windows-desktop-"));
  const file = join(dir, ".office/packages/opencode/scripts/windows-desktop.sh");

  scratch.push(dir);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, `echo "$1" >> "${join(dir, "calls")}"\n${body}\n`);

  const inputs = (windows_desktop?: boolean) => ({
    office: { dir, name: "test", launcher: "office" },
    machineData: join(dir, "state/data/opencode"),
    settings: Schema.decodeSync(Settings)(windows_desktop === undefined ? {} : { windows_desktop }),
    entries: () => [],
    host: { timers: { set: () => Effect.succeed([]), clear: () => Effect.succeed([]), status: () => Effect.succeed([]) } },
    machine: fakeMachine(),
  });
  const up = (windows_desktop?: boolean) => definition.up!({ ...inputs(windows_desktop), updateExcluded: () => Effect.succeed([]) });
  const check = (windows_desktop?: boolean) => definition.check!(inputs(windows_desktop)).pipe(Effect.map(results => results.filter(result => result.level !== "passed")));
  const calls = () => existsSync(join(dir, "calls")) ? readFileSync(join(dir, "calls"), "utf8").trim().split("\n") : [];

  return { up, check, calls };
}

const missing = (installed: string) => `[ "$1" = version ] && exit 0; echo "${installed}"`;

test("without the setting, up and check never ask Windows", async () => {
  const stand = office("exit 127");

  expect(await run(stand.up())).toEqual([]);
  expect(await run(stand.up(false))).toEqual([]);
  expect(await run(stand.check(false))).toEqual([]);
  expect(stand.calls()).toEqual([]);
});

test("up installs the app only while Windows doesn't list it", async () => {
  const there = office('[ "$1" = version ] && echo 2.5.1');
  const absent = office(missing("installed OpenCode's desktop app 2.5.1 on Windows"));

  expect(await run(there.up(true))).toEqual([]);
  expect(there.calls()).toEqual(["version"]);
  expect(await run(absent.up(true))).toEqual(["installed OpenCode's desktop app 2.5.1 on Windows"]);
  expect(absent.calls()).toEqual(["version", "install"]);
});

test("check warns while the app is missing, and up fails and check warns in the script's words when it can't work", async () => {
  expect(await run(office('[ "$1" = version ] && echo 2.5.1').check(true))).toEqual([]);
  expect(await run(office(missing("")).check(true))).toEqual([{ level: "warning", message: expect.stringContaining("isn't installed for this Windows user") }]);

  const said = "OpenCode's desktop app wasn't installed: its installer exited 2";
  const failure = await failureOf(office(`[ "$1" = version ] && exit 0; echo "${said}" >&2; exit 1`).up(true));

  expect(Predicate.isTagged(failure, "PackageError")).toBe(true);
  expect(failure.message).toBe(said);

  const unreachable = "OpenCode's desktop app installs on Windows, and this isn't WSL with Windows interop and /mnt/c";

  expect(await run(office(`echo "${unreachable}" >&2; exit 127`).check(true))).toEqual([{ level: "warning", message: unreachable }]);
});