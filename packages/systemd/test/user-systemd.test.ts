// The live user manager's contract: the command line each operation runs and how it reads the
// answer, against a stand-in for systemctl that records its words.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";

import { failureOf, run } from "../../../test/support/effect.ts";
import { UserSystemd } from "../user-systemd.ts";
import type { Manager } from "../user-systemd.ts";

let root: string;
const savedPath = process.env.PATH;

// Each run appends its words, bracketed, as one line; it prints `out` and `err` and exits with `status`.
const standIn = (dir: string) => `#!/bin/sh
printf '%s' "$(basename "$0")" >> '${dir}/calls'
for word; do printf ' [%s]' "$word" >> '${dir}/calls'; done
printf '\\n' >> '${dir}/calls'
[ -f '${dir}/out' ] && cat '${dir}/out'
[ -f '${dir}/err' ] && cat '${dir}/err' >&2
exit "$(cat '${dir}/status' 2>/dev/null || echo 0)"
`;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "office-user-systemd-"));
  mkdirSync(join(root, "bin"));

  writeFileSync(join(root, "bin/systemctl"), standIn(root));
  chmodSync(join(root, "bin/systemctl"), 0o755);

  process.env.PATH = `${join(root, "bin")}:/usr/bin:/bin`;
});

afterEach(() => {
  process.env.PATH = savedPath;
  rmSync(root, { recursive: true, force: true });
});

const answer = (out: string, status = 0, err = "") => {
  writeFileSync(join(root, "out"), out);
  writeFileSync(join(root, "status"), String(status));
  writeFileSync(join(root, "err"), err);
};

/** The runs since the last look, one line each. */
const calls = () => {
  const path = join(root, "calls");
  const text = existsSync(path) ? readFileSync(path, "utf8") : "";

  rmSync(path, { force: true });

  return text.split("\n").filter(line => line !== "");
};

const systemd = <A, E, R>(use: (service: Manager) => Effect.Effect<A, E, R>) => Effect.gen(function* () {
  return yield* use(yield* UserSystemd);
});

test("state reads a unit's properties in one show, a missing one as empty", async () => {
  answer("FragmentPath=/u/x.service\nDropInPaths=\nActiveState=activating\nSubState=auto-restart\nUnitFileState=enabled\nMainPID=4242\nInvocationID=abc\nNeedDaemonReload=yes\nExecMainPID=4100\nExecMainCode=1\nExecMainStatus=0\n");
  expect(await run(systemd(s => s.state("x.service")))).toEqual({
    fragment: "/u/x.service", dropIns: "", active: "activating", sub: "auto-restart", enabled: "enabled", pid: 4242, invocation: "abc", stale: true,
    exited: { pid: 4100, code: "1", status: "0" },
  });
  answer("ActiveState=inactive\nMainPID=0\nNeedDaemonReload=no\n");
  expect(await run(systemd(s => s.state("y.timer")))).toEqual({ fragment: "", dropIns: "", active: "inactive", sub: "", enabled: "", pid: 0, invocation: "", stale: false, exited: { pid: 0, code: "", status: "" } });
  expect(calls()).toEqual([
    "systemctl [--user] [show] [--property=FragmentPath,DropInPaths,ActiveState,SubState,UnitFileState,MainPID,InvocationID,NeedDaemonReload,ExecMainPID,ExecMainCode,ExecMainStatus] [x.service]",
    "systemctl [--user] [show] [--property=FragmentPath,DropInPaths,ActiveState,SubState,UnitFileState,MainPID,InvocationID,NeedDaemonReload,ExecMainPID,ExecMainCode,ExecMainStatus] [y.timer]",
  ]);
});

test("timer reads whether a timer is active and when it elapses, leaving out what systemd leaves empty", async () => {
  answer("ActiveState=active\nNextElapseUSecRealtime=Mon 2026-12-07 06:15:00 UTC\nLastTriggerUSec=\n");
  expect(await run(systemd(s => s.timer("x.timer")))).toEqual({ active: true, next: "Mon 2026-12-07 06:15:00 UTC" });
  expect(calls()).toEqual(["systemctl [--user] [show] [x.timer] [--property=ActiveState,NextElapseUSecRealtime,LastTriggerUSec]"]);
});

test("each change is one systemctl run", async () => {
  answer("");
  await run(Effect.gen(function* () {
    const s = yield* UserSystemd;

    yield* s.enable(["a.service"], { reload: false });
    yield* s.enable(["a.timer", "b.timer"], { start: true });
    yield* s.enable(["/u/c.service"]);
    yield* s.disable(["a.timer", "b.timer"]);
    yield* s.start("a.service");
    yield* s.stop(["a.service", "b.service"]);
    yield* s.restart("a.service");
    yield* s.tryRestart("a.service");
    yield* s.reload;
  }));
  expect(calls()).toEqual([
    "systemctl [--user] [enable] [--no-reload] [a.service]",
    "systemctl [--user] [enable] [--now] [a.timer] [b.timer]",
    "systemctl [--user] [enable] [/u/c.service]",
    "systemctl [--user] [disable] [--now] [a.timer] [b.timer]",
    "systemctl [--user] [start] [a.service]",
    "systemctl [--user] [stop] [a.service] [b.service]",
    "systemctl [--user] [restart] [a.service]",
    "systemctl [--user] [try-restart] [a.service]",
    "systemctl [--user] [daemon-reload]",
  ]);
});

test("a refused call fails with systemctl's words, or points at the journal when it has none", async () => {
  answer("", 1, "Unit a.service not found.\n");
  expect((await failureOf(systemd(s => s.start("a.service")))).message).toBe("systemctl --user start a.service failed: Unit a.service not found.");
  answer("", 1);
  expect((await failureOf(systemd(s => s.state("a.service")))).message).toBe(`systemctl --user show --property=FragmentPath,DropInPaths,ActiveState,SubState,UnitFileState,MainPID,InvocationID,NeedDaemonReload,ExecMainPID,ExecMainCode,ExecMainStatus a.service failed: see systemd's user journal`);
});
