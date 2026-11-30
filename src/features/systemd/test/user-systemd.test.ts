// The live user manager's contract: the command line each operation runs and how it reads the
// answer, against stand-ins for systemctl and systemd-run that record their words.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";

import { failureOf, run } from "../../../../test/support/effect.ts";
import { UserSystemd } from "../user-systemd.ts";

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

  for (const program of ["systemctl", "systemd-run"]) {
    writeFileSync(join(root, "bin", program), standIn(root));
    chmodSync(join(root, "bin", program), 0o755);
  }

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

const systemd = <A, E>(use: (service: UserSystemd["Service"]) => Effect.Effect<A, E>) => UserSystemd.use(use);

test("available asks for the manager's version and reads its exit status", async () => {
  answer("Version=259\n");
  expect(await run(systemd(s => s.available))).toBe(true);
  answer("", 1, "Failed to connect to bus");
  expect(await run(systemd(s => s.available))).toBe(false);
  expect(calls()).toEqual(["systemctl [--user] [show] [--property=Version]", "systemctl [--user] [show] [--property=Version]"]);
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

test("isActive asks quietly and reads the exit status; a manager that can't answer says no", async () => {
  answer("");
  expect(await run(systemd(s => s.isActive("x.service")))).toBe(true);
  answer("", 3);
  expect(await run(systemd(s => s.isActive("x.service")))).toBe(false);
  expect(calls()).toEqual(["systemctl [--user] [is-active] [--quiet] [x.service]", "systemctl [--user] [is-active] [--quiet] [x.service]"]);
  rmSync(join(root, "bin/systemctl"));
  expect(await run(systemd(s => s.isActive("x.service")))).toBe(false);
});

test("timer reads whether a timer is active and when it elapses, leaving out what systemd leaves empty", async () => {
  answer("ActiveState=active\nNextElapseUSecRealtime=Mon 2026-12-07 06:15:00 UTC\nLastTriggerUSec=\n");
  expect(await run(systemd(s => s.timer("x.timer")))).toEqual({ active: true, next: "Mon 2026-12-07 06:15:00 UTC" });
  expect(calls()).toEqual(["systemctl [--user] [show] [x.timer] [--property=ActiveState,NextElapseUSecRealtime,LastTriggerUSec]"]);
});

test("environment reads the manager's variables, a value with = kept whole", async () => {
  answer("HOME=/home/u\nXDG_STATE_HOME=/s\nOPTS=a=b\n");
  expect(await run(systemd(s => s.environment))).toEqual({ HOME: "/home/u", XDG_STATE_HOME: "/s", OPTS: "a=b" });
  expect(calls()).toEqual(["systemctl [--user] [show-environment]"]);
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

test("queue hands the script to /bin/sh in a transient unit the manager collects, without waiting for it", async () => {
  answer("");
  await run(systemd(s => s.queue("x-restart.service", "set -eu\nexec true")));
  expect(calls()).toEqual(["systemd-run [--user] [--collect] [--no-block] [--quiet] [--unit] [x-restart.service] [/bin/sh] [-c] [set -eu", "exec true]"]);
  answer("", 1, "Failed to start transient service unit");
  expect((await failureOf(systemd(s => s.queue("x-restart.service", "true")))).message).toBe("systemd-run --user --unit x-restart.service failed: Failed to start transient service unit");
});
