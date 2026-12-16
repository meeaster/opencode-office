import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect, Predicate } from "effect";

import { failureOf, run } from "../../../test/support/effect.ts";
import browser from "../office.ts";
import { fakeMachine } from "../../../test/support/host-machine.ts";

test("Deadbolt leaves Windows and the vault alone when disabled", async () => {
  const inputs = {
    office: { dir: "/no-such-office", mode: "host" as const, name: "test", launcher: "office" },
    machineData: "/no-such-office/state/data/browser",
    settings: { deadbolt: false, browse: true, agent_browser_tools: "core", system_chrome: false },
    entries: () => [],
    host: { timers: { set: () => Effect.succeed([]), clear: () => Effect.succeed([]), status: () => Effect.succeed([]) } },
    machine: fakeMachine(),
  };

  expect(await run(browser.check!(inputs))).toEqual([]);
  expect(await run(browser.up!({ ...inputs, updateExcluded: () => Effect.succeed([]) }))).toBeUndefined();
});

test("Deadbolt setup cannot install in Windows from an isolated office home", () => {
  const script = join(import.meta.dir, "../scripts/deadbolt.py");
  const result = Bun.spawnSync(["/usr/bin/python3", script, "install"], { env: { HOME: "/no-such-office" } });

  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain("WSL user's real home");
});

const scripts = join(import.meta.dir, "../scripts");

/** Runs Python with deadbolt.py importable; returns its exit status, stdout and stderr. */
const python = (code: string) => {
  const result = Bun.spawnSync(["/usr/bin/python3", "-B", "-c", `import sys; sys.path.insert(0, ${JSON.stringify(scripts)}); import deadbolt\n${code}`]);
  return { status: result.exitCode, stdout: result.stdout.toString().trim(), stderr: result.stderr.toString() };
};

/** A stand-in for the relay .exe: each call takes the next behavior from the list, counting calls in a file. */
const fakeRelay = (behaviors: Array<"hang" | "ready" | "garbage" | "exit">) => {
  const dir = mkdtempSync(join(tmpdir(), "deadbolt-relay-"));
  const relay = join(dir, "relay");
  writeFileSync(relay, `#!/usr/bin/python3
import json, struct, sys, time
from pathlib import Path
count = Path(${JSON.stringify(join(dir, "count"))})
n = int(count.read_text()) if count.exists() else 0
count.write_text(str(n + 1))
behavior = ${JSON.stringify(behaviors)}[n]
sys.stdin.buffer.read()
if behavior == "hang":
    time.sleep(30)
elif behavior == "exit":
    sys.exit(2)
reply = b"not json" if behavior == "garbage" else json.dumps({"type": "hello", "id": "1", "status": "locked"}).encode()
sys.stdout.buffer.write(struct.pack("<I", len(reply)) + reply)
`);
  chmodSync(relay, 0o755);
  return { relay, calls: () => existsSync(join(dir, "count")) ? Number(readFileSync(join(dir, "count"), "utf8")) : 0, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
};

const verify = (relay: string) => python(`
try:
    print(deadbolt.verify(${JSON.stringify(relay)}, "chrome-extension://x/", timeout=0.3, attempts=3))
except deadbolt.InteropTimeout as error:
    print("timeout:", error)
except Exception as error:
    print("error:", type(error).__name__)
`);

test("a Deadbolt bridge that hangs is asked again, and a later answer counts", () => {
  const fake = fakeRelay(["hang", "hang", "ready"]);
  try {
    expect(verify(fake.relay).stdout).toBe("locked");
    expect(fake.calls()).toBe(3);
  } finally {
    fake.cleanup();
  }
});

test("a Deadbolt bridge that never answers is an interop timeout, which check exits with apart from other faults", () => {
  const fake = fakeRelay(["hang", "hang", "hang"]);
  try {
    expect(verify(fake.relay).stdout).toContain("timeout: Windows→WSL interop timed out");
    expect(fake.calls()).toBe(3);
  } finally {
    fake.cleanup();
  }

  const exited = python(`
def hung(install):
    raise deadbolt.InteropTimeout("wsl.exe hung")
deadbolt.run = hung
deadbolt.main("check")
`);
  expect(exited.status).toBe(3);
  expect(exited.stderr.trim()).toBe("Deadbolt: wsl.exe hung");
});

test("a Deadbolt bridge that answers wrongly or exits with an error fails at once, without asking again", () => {
  for (const behavior of ["garbage", "exit"] as const) {
    const fake = fakeRelay([behavior, "ready"]);
    try {
      expect(verify(fake.relay).stdout).toMatch(/^error: (JSONDecodeError|CalledProcessError)$/);
      expect(fake.calls()).toBe(1);
    } finally {
      fake.cleanup();
    }
  }
});

test("check warns of an interop timeout but fails any other exit, and up fails on both", async () => {
  const office = mkdtempSync(join(tmpdir(), "deadbolt-office-"));
  const script = join(office, ".office/packages/browser/scripts/deadbolt.py");
  mkdirSync(join(script, ".."), { recursive: true });
  const inputs = {
    office: { dir: office, mode: "host" as const, name: "test", launcher: "office" },
    machineData: join(office, "state/data/browser"),
    settings: { deadbolt: true, browse: true, agent_browser_tools: "core", system_chrome: false },
    entries: () => [],
    host: { timers: { set: () => Effect.succeed([]), clear: () => Effect.succeed([]), status: () => Effect.succeed([]) } },
    machine: fakeMachine(),
  };
  try {
    for (const [status, level] of [[3, "warning"], [1, "failed"]] as const) {
      writeFileSync(script, `import sys\nprint("Deadbolt: said ${status}", file=sys.stderr)\nsys.exit(${status})\n`);
      expect(await run(browser.check!(inputs))).toEqual([{ level, message: `Deadbolt: said ${status}` }]);
      const failure = await failureOf(browser.up!({ ...inputs, updateExcluded: () => Effect.succeed([]) }));
      expect(Predicate.isTagged(failure, "PackageError")).toBe(true);
      expect(failure.message).toBe(`Deadbolt: said ${status}`);
    }
  } finally {
    rmSync(office, { recursive: true, force: true });
  }
});
