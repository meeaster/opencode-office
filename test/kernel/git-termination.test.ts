// A terminated office takes the git it started with it, and git's transport helper and the
// helper's own command too: git doesn't stop its children when it is signalled.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { git } from "../support/git.ts";
import { alive, hangingCommand } from "../support/hanging.ts";

const root = new URL("../../", import.meta.url).pathname;
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "office-git-termination-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** A repository whose origin is reached over "ssh" by `command`, which never answers. */
function hangingRemote(command: string) {
  const repo = join(dir, "repo");

  git(["init", "-q", repo]);
  git(["remote", "add", "origin", "ssh://example.invalid/repo.git"], repo);
  git(["config", "core.sshCommand", command], repo);
  git(["config", "ssh.variant", "simple"], repo);

  return repo;
}

/**
 * A Bun process running an Effect that fetches into `repo` through office's git: outside a
 * report, in one, or in one as a reference fetch whose git holds the checkout's lease.
 */
function office(repo: string, body: "plain" | "reported" | "holding") {
  const fetch = body === "holding"
    ? `referenceGit({ dir: ${JSON.stringify(repo)}, url: "ssh://example.invalid/repo.git" }, openSync(${JSON.stringify(join(dir, "lease"))}, "w")).fetchExisting({}, Effect.void)`
    : `git(["fetch", "origin"], ${JSON.stringify(repo)})`;
  const program = `
    import { openSync } from "node:fs";
    import * as BunServices from "@effect/platform-bun/BunServices";
    import { Effect } from "effect";
    import { git, referenceGit } from "./src/git.ts";
    import { reported } from "./src/report/index.ts";
    const body = ${body === "plain" ? fetch : `reported("sync", "office t", () => ${fetch})`};
    await Effect.runPromise(body.pipe(Effect.provide(BunServices.layer))).catch(() => {});
  `;

  // The test launcher allows git only file URLs.
  return Bun.spawn([process.execPath, "--no-install", "-e", program], { cwd: root, env: { ...process.env, GIT_ALLOW_PROTOCOL: "ssh" }, stdin: "ignore", stdout: "ignore", stderr: "pipe" });
}

// Outside a report nothing answers the signal, and office dies of it as it always did; a report
// interrupts the command, says so, and ends as `reported` does.
const cases = [
  { body: "plain", signal: "SIGTERM", ended: { signalCode: "SIGTERM" }, said: "" },
  { body: "plain", signal: "SIGINT", ended: { signalCode: "SIGINT" }, said: "" },
  { body: "plain", signal: "SIGHUP", ended: { signalCode: "SIGHUP" }, said: "" },
  { body: "reported", signal: "SIGTERM", ended: { signalCode: "SIGTERM" }, said: "office sync: interrupted; run office sync again to continue\n" },
  { body: "reported", signal: "SIGINT", ended: { exitCode: 130 }, said: "office sync: interrupted; run office sync again to continue\n" },
  { body: "reported", signal: "SIGHUP", ended: { signalCode: "SIGHUP" }, said: "office sync: interrupted; run office sync again to continue\n" },
  { body: "reported", signal: "SIGTERM", ended: { signalCode: "SIGTERM" }, said: "office sync: interrupted; run office sync again to continue\n", ignoreTerm: true },
  { body: "holding", signal: "SIGTERM", ended: { signalCode: "SIGTERM" }, said: "office sync: interrupted; run office sync again to continue\n", ignoreTerm: true },
  { body: "holding", signal: "SIGTERM", ended: { signalCode: "SIGTERM" }, said: "office sync: interrupted; run office sync again to continue\n" },
] as const;

for (const { body, signal, ended, said, ...more } of cases) {
  const ignoreTerm = "ignoreTerm" in more;

  test(`${signal} to an office running git ${{ plain: "outside a report", reported: "in a report", holding: "holding a lease in a report" }[body]} stops git's transport helper and the helper's child${ignoreTerm ? ", killing them when they ignore SIGTERM" : ""}`, async () => {
    const helper = hangingCommand(dir, { ignoreTerm });
    const child = office(hangingRemote(helper.script), body);

    try {
      const [script, sleeper] = await helper.started;

      expect([alive(script), alive(sleeper)]).toEqual([true, true]);
      child.kill(signal);
      await child.exited;
      expect({ exitCode: child.exitCode ?? undefined, signalCode: child.signalCode ?? undefined }).toEqual({ exitCode: undefined, signalCode: undefined, ...ended });
      expect(await new Response(child.stderr).text()).toBe(said);
      expect(await helper.exitedWithin(3000)).toBe(true);
      expect([alive(script), alive(sleeper)]).toEqual([false, false]);
    } finally {
      child.kill("SIGKILL");
      await helper.cleanup();
    }
  });
}
