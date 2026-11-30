import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { Effect } from "effect";

import { restartStaleServer, type ServerPlan, serverReport, staleServer, startServer } from "../host-server.ts";
import { failureOf as cliFailureOf, run as cliRun } from "../../../../test/support/effect.ts";
import { readOffice } from "../../../../test/support/office.ts";
import { fakeUserSystemd } from "../../../../test/support/user-systemd.ts";

let root: string;

let server: ReturnType<typeof Bun.serve>;

let fake: ReturnType<typeof fakeUserSystemd>;

const run = <A, E>(effect: Parameters<typeof cliRun<A, E>>[0]) => cliRun(Effect.provide(effect, fake.layer));
const failureOf = <A, E>(effect: Parameters<typeof cliFailureOf<A, E>>[0]) => cliFailureOf(Effect.provide(effect, fake.layer));

const savedUnits = process.env.OFFICE_SYSTEMD_USER_DIR;

const unit = "office-stale-opencode.service";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "office-server-test-"));
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      if (new URL(request.url).pathname !== "/api/info" || request.headers.get("authorization") !== `Basic ${btoa("opencode:fixture-password")}`) return new Response(null, { status: 401 });

      return new Response(readFileSync(join(root, "info.json"), "utf8"), { headers: { "content-type": "application/json" } });
    },
  });
});

afterEach(() => {
  process.env.OFFICE_SYSTEMD_USER_DIR = savedUnits;

  for (const name of ["pid", "new-pid"]) {
    try {
      process.kill(Number(readFileSync(join(root, name), "utf8")));
    } catch {
      // Already gone.
    }
  }

  server.stop(true);
  rmSync(root, { recursive: true, force: true });
});

function write(path: string, text: string, mode = 0o644): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text, { mode });
}

/** A process standing for OpenCode, started under `revision`, as the unit starts it. */
function serve(revision: string): number {
  const child = Bun.spawn(["sleep", "60"], { env: { OFFICE_SERVER_REVISION: revision }, stdio: ["ignore", "ignore", "ignore"] });

  child.unref();

  return child.pid;
}

/** The unit running `pid` from its file, or stopped, and the server answering as `pid`. */
function status(pid: number, active = true): void {
  fake.units.set(unit, { active: active ? "active" : "inactive", enabled: "enabled", pid: active ? pid : 0, invocation: "" });
  write("info.json", JSON.stringify({ pid, version: "2.3.0" }));
}

/** A restart: the old process goes, and a new one answers under next-revision. */
function relaunch(): number {
  try {
    process.kill(Number(readFileSync(join(root, "pid"), "utf8")));
  } catch {
    // Already gone.
  }

  const pid = serve(readFileSync(join(root, "next-revision"), "utf8"));

  write("new-pid", String(pid));
  write("info.json", JSON.stringify({ pid, version: "2.3.0" }));

  return pid;
}

/** An office with a managed server whose unit runs a process started under `revision`, on an in-memory user manager. */
async function fixture(revision: string) {
  write("office.yaml", `name: stale\nstate: runtime\nopencode: {mode: host, managed: true, url: '${server.url.origin}'}\n`);
  write("runtime/secrets.env", "OPENCODE_PASSWORD=fixture-password\n");
  fake = fakeUserSystemd({ launch: relaunch });
  fake.overrides.set(unit, { fragment: join(root, "units", unit) });

  const pid = serve(revision);

  write("pid", String(pid));
  status(pid);

  const plan: ServerPlan = { unit, path: join(root, "units", unit), program: "opencode", text: "", revision: "current", hasSecrets: false };

  return { office: await readOffice(root), plan, pid };
}

test.skipIf(process.platform !== "linux")("a unit process started under an older revision is stale; a current, stopped or foreign one is not", async () => {
  const { office, plan, pid } = await fixture("older");

  expect(await run(staleServer(office, plan))).toEqual({ unit, pid, inside: false });
  expect(await run(staleServer(office, { ...plan, revision: "older" }))).toBeUndefined();

  // The address answers with a process that isn't the unit's: not the office's to restart.
  write("info.json", JSON.stringify({ pid: pid + 100000, version: "2.3.0" }));

  expect(await run(staleServer(office, plan))).toBeUndefined();

  status(pid, false);

  expect(await run(staleServer(office, plan))).toBeUndefined();

  status(pid);

  expect(await run(staleServer(office, { ...plan, path: join(root, "elsewhere") }))).toBeUndefined();
});

test.skipIf(process.platform !== "linux")("restarting restarts the unit alone and waits for a new process with the current revision", async () => {
  const { office, plan, pid } = await fixture("older");

  write("next-revision", "current");

  const stale = await run(staleServer(office, plan));

  if (stale === undefined) throw new Error("the fixture's server isn't stale");

  const fresh = await run(restartStaleServer(office, plan, stale));

  expect(fresh).toBe(Number(readFileSync(join(root, "new-pid"), "utf8")));
  expect(fresh).not.toBe(pid);
  expect(fake.calls).toEqual([`restart ${unit}`]);
  expect(await run(staleServer(office, plan))).toBeUndefined();

  expect((await failureOf(restartStaleServer(office, plan, { ...stale, inside: true }))).message).toContain("queue the restart instead");
});

test.skipIf(process.platform !== "linux")("a restart that comes back with other settings fails rather than claiming the change applied", async () => {
  const { office, plan } = await fixture("older");

  write("next-revision", "older");

  const stale = await run(staleServer(office, plan));

  if (stale === undefined) throw new Error("the fixture's server isn't stale");

  expect((await failureOf(restartStaleServer(office, plan, stale))).message).toContain("but not with the current settings");
});

/** What `startServer` said, asked systemd to do and queued, for a server running under `revision`. */
async function started(revision: string, upgrade: boolean, written: "unchanged" | "written" | "held") {
  const { office, plan } = await fixture(revision);
  const said = spyOn(console, "log").mockImplementation(() => undefined);

  process.env.OFFICE_SYSTEMD_USER_DIR = join(root, "units");

  let lines: string[] = [];

  try {
    await run(startServer(office, plan, upgrade, written));
  } finally {
    lines = said.mock.calls.map(([line]) => String(line));
    said.mockRestore();
  }

  return { said: lines, calls: fake.calls, queued: fake.queued };
}

test.skipIf(process.platform !== "linux")("an unchanged running server is verified by its authenticated PID and revision, and --upgrade doesn't restart it", async () => {
  const { said, calls } = await started("current", true, "unchanged");

  expect(calls).toEqual([]);
  expect(said.at(-1)).toContain("verified OpenCode at systemd PID");
});

test.skipIf(process.platform !== "linux")("a held definition or older revision is pending on plain up, never verified, and nothing restarts", async () => {
  const { said, calls } = await started("older", false, "held");

  expect(calls).toEqual([]);
  expect(said.at(-1)).toContain("under its previous settings and unit definition; office setup offers the restart");
  expect(said.join("\n")).not.toContain("verified");
});

test.skipIf(process.platform !== "linux")("a held definition is pending even when the running process has the current revision", async () => {
  const { said, calls } = await started("current", false, "held");

  expect(calls).toEqual([]);
  expect(said.at(-1)).toContain("with the current settings, but its installed unit definition differs; office up --upgrade installs it");
  expect(said.join("\n")).not.toContain("verified");
});

test.skipIf(process.platform !== "linux")("--upgrade queues a restart of a stale server in a job of its own, which an explicit stop still prevents, and doesn't claim it healthy", async () => {
  const { said, calls, queued } = await started("older", true, "written");
  const job = "office-stale-opencode-restart.service";

  expect(calls).toEqual([`queue ${job}`]);
  expect(queued.get(job)).toStartWith(`set -eu\ntest -f '${join(root, "runtime/managed-opencode.wanted")}' || exit 0\n`);
  expect(queued.get(job)).toEndWith(`\nexec systemctl --user restart ${unit}`);
  expect(said.join("\n")).not.toContain("verified");
  expect(said.at(-1)).toContain("queueing OpenCode restart independently of this terminal");
});

test.skipIf(process.platform !== "linux")("check reports a held unit definition as pending, never as matching and current", async () => {
  const { office, plan, pid } = await fixture("current");

  expect(await run(serverReport(office, plan, "current"))).toEqual({ ok: true, detail: expect.stringContaining(`unit matches; enabled; active; opencode; server and unit PID ${pid}; no server secrets`) });
  expect(await run(serverReport(office, plan, "pending"))).toEqual({ ok: "warn", detail: expect.stringContaining("unit definition pending; enabled; active; opencode; server and unit PID") });
  expect((await run(serverReport(office, plan, "pending"))).detail).toContain("restart pending");
  expect((await run(serverReport(office, plan, "different"))).ok).toBe(false);
});
