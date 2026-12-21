// Needs local Docker and a build image, so it runs outside the unit tests:
// BUILD_IMAGE=sha256:... bun test ./packages/evals/test/build.integration.ts
import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listRuns, store } from "../src/adapters/store.ts";
import { eligibility } from "../src/core/builds.ts";
import { evalTemp } from "../src/adapters/lifecycle.ts";
import { buildOffice } from "./build.fixture.ts";

const image = process.env.BUILD_IMAGE;
if (!image) {
  throw Error("Set BUILD_IMAGE to a local build image ID");
}
const minutes = 120_000;
let root: string;
let office: ReturnType<typeof buildOffice>;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "eval-build-"));
  office = buildOffice(root, image);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const temporary = () =>
  existsSync(evalTemp)
    ? readdirSync(evalTemp).filter((name) => /^eval-(home|workspace)-/.test(name))
    : [];
function leftovers() {
  return [
    ["ps", "-a"],
    ["network", "ls"],
    ["image", "ls"],
  ].flatMap((list) =>
    execFileSync("docker", [...list, "-q", "--filter", "label=office-evals.owner"], {
      encoding: "utf8",
    })
      .split("\n")
      .filter(Boolean),
  );
}
async function build(scenario: string, caseId?: string, during?: (pid: number) => Promise<void>) {
  const library = join(root, "evals");
  const before = new Set(listRuns(library));
  const files = new Set(temporary());
  const child = office.start(scenario, caseId);
  await during?.(child.pid);
  const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
  expect(leftovers()).toEqual([]);
  expect(temporary().filter((name) => !files.has(name))).toEqual([]);
  const run = listRuns(library).find((r) => !before.has(r));
  if (!run) {
    throw Error(stderr);
  }
  const storage = store(library, run);
  const [saved] = storage.builds();
  if (!saved) {
    throw Error(stderr);
  }
  expect(saved.build.cleanup).toBe("removed");
  const { patch } = saved.build;
  return {
    ...saved,
    code,
    stderr,
    run,
    storage,
    trial: storage.trials()[0],
    patch: patch.status === "saved" ? readFileSync(storage.path(patch.path), "utf8") : null,
    verdict: eligibility(saved.build, saved.checks),
  };
}

test(
  "a finished build saves its patch, sessions, usage and passing checks",
  async () => {
    const b = await build("success");
    expect(b.code).toBe(0);
    expect(b.verdict).toEqual({ eligible: true, reasons: [], flags: [] });
    // The builder committed its work; the patch still covers it.
    expect(b.patch).toContain('+  return args.includes("--shout")');
    expect(b.patch).not.toContain("node_modules");
    expect(b.build.model).toMatchObject({
      status: "match",
      source: "provider-response",
      auxiliary: [],
    });
    expect(b.build.metrics).toMatchObject({ partial: false, subagents: 1 });
    expect(b.build.metrics?.reportedCost).toBeGreaterThan(0);
    expect(b.build.inputs).toMatchObject({ commit: office.ref, image });
    expect(b.checks?.checks.map((c) => `${c.id} ${c.status} ${c.reason}`)).toEqual([
      "shouts passed null",
      "empty did_not_run wrong_test_count",
      "libraries passed null",
    ]);
    expect(b.trial.outcome).toMatchObject({ status: "completed", diffPath: expect.any(String) });
    const sessions: unknown = JSON.parse(
      readFileSync(b.storage.path(b.build.sessionsPath ?? ""), "utf8"),
    );
    expect(sessions).toMatchObject({
      sessions: [{ parent: null }, { parent: expect.any(String) }],
    });

    // Corrected checks can be rerun on the saved patch, and stale results are recognised.
    const revision = b.checks?.checksRevision;
    const file = `${office.experiment}/checks/greeting/shout.test.ts`;
    const original = readFileSync(join(root, file), "utf8");
    office.write(file, original.replace("HELLO, ANN", "SOMETHING ELSE"));
    const rerun = await office.cli("check", b.run);
    office.write(file, original);
    expect(rerun.code).toBe(1);
    const [again] = b.storage.builds();
    expect(again.build).toEqual(b.build);
    expect(eligibility(again.build, again.checks).reasons).toEqual(["essential_failed"]);
    expect(eligibility(again.build, again.checks, revision).reasons).toEqual(["stale_checks"]);
    expect(leftovers()).toEqual([]);
  },
  minutes,
);

test(
  "builds that change nothing or get it wrong are never eligible",
  async () => {
    const none = await build("unchanged");
    expect(none.build.patch).toEqual({ status: "no_change" });
    expect(none.checks?.apply).toBe("no_patch");
    expect(none.checks?.checks.every((c) => c.status === "did_not_run")).toBe(true);
    expect(none.verdict.reasons).toEqual(["no_change"]);

    const wrong = await build("wrong");
    expect(wrong.build.end).toEqual({ status: "finished" });
    expect(wrong.checks?.checks[0]).toMatchObject({ status: "failed", failures: ["shouts"] });
    expect(wrong.verdict.reasons).toEqual(["essential_failed"]);
  },
  minutes,
);

test(
  "timeouts, interruptions and provider failures keep the partial patch and usage",
  async () => {
    const slow = await build("slow", "short");
    expect(slow.build.end).toEqual({ status: "timed_out" });
    expect(slow.build.wallMs).toBeGreaterThan(14_000);
    expect(slow.build.wallMs).toBeLessThan(25_000);
    expect(slow.build.metrics).toMatchObject({ partial: true });
    expect(slow.build.metrics?.tokens.input).toBeGreaterThan(0);
    expect(slow.patch).toContain("--shout");
    expect(slow.checks?.checks[0].status).toBe("passed");
    expect(slow.verdict.reasons).toEqual(["build_timed_out"]);

    const stopped = await build("slow", "greeting", async (pid) => {
      const inside = () =>
        execFileSync("docker", ["ps", "-q", "--filter", "label=office-evals.owner"], {
          encoding: "utf8",
        })
          .split("\n")
          .filter(Boolean)
          .some((id) => {
            try {
              return execFileSync("docker", ["top", id], { encoding: "utf8" }).includes(
                "sleep 300",
              );
            } catch {
              return false;
            }
          });
      while (!inside()) {
        await Bun.sleep(300);
      }
      process.kill(pid, "SIGINT");
    });
    expect(stopped.code).not.toBe(0);
    expect(stopped.build.end).toEqual({ status: "interrupted" });
    expect(stopped.trial.outcome).toMatchObject({ status: "failed", reason: "interrupted" });
    expect(stopped.patch).toContain("--shout");
    expect(stopped.checks).toBeNull();
    expect(stopped.verdict.reasons).toEqual(["build_interrupted", "not_checked"]);

    const broken = await build("broken");
    expect(broken.build.end).toEqual({ status: "failed", reason: "provider_error" });
    expect(broken.patch).toContain("--shout");
    expect(broken.build.metrics?.tokens.input).toBeGreaterThan(0);
    expect(broken.verdict.reasons).toEqual(["build_failed"]);
  },
  3 * minutes,
);

test(
  "a quota stop holds the provider",
  async () => {
    const library = mkdtempSync(join(tmpdir(), "eval-quota-"));
    const main = { root, office };
    try {
      root = library;
      office = buildOffice(root, image);
      const quota = await build("quota");
      expect(quota.code).toBe(3);
      expect(quota.build.end).toEqual({ status: "quota_exhausted" });
      expect(quota.checks).toBeNull();
      const args = "run greeter --case greeting --variants quota --bootstrap-usd 1 --budget 5";
      const held = await office.cli(...args.split(" "), "--dry-run");
      expect(held.code).toBe(3);
      expect(held.stderr).toContain("quota_exhausted: simulated");
      expect(held.stdout.trim()).toBe("[]");
    } finally {
      ({ root, office } = main);
      rmSync(library, { recursive: true, force: true });
    }
  },
  minutes,
);

test(
  "the builder sees no host files, history, checks or network",
  async () => {
    const { patch } = await build("probe");
    const lines = patch?.split("\n").filter((l) => /^\+[^+]/.test(l));
    expect(lines?.sort()).toEqual([
      "+CapBnd:\t0000000000000000",
      "+CapEff:\t0000000000000000",
      "+commits 1 remotes 0",
      "+homes builder ",
      "+libstdc++ loads",
      "+reachable nothing",
    ]);
  },
  minutes,
);

test(
  "a patch cannot replace the checks or forge their report",
  async () => {
    const b = await build("tamper");
    expect(b.patch).toContain("bunfig.toml");
    expect(b.patch).not.toContain(".git/hooks");
    expect(b.checks?.checks[0]).toMatchObject({ status: "failed", reason: "test_failed" });
    expect(b.verdict.eligible).toBe(false);

    const escape = join(root, "escape.patch");
    for (const [path, message] of [
      ["../../checks/shout.test.ts", "invalid path"],
      ["/checks/shout.test.ts", "invalid path"],
      [".git/hooks/post-checkout", "invalid path"],
    ]) {
      writeFileSync(
        escape,
        `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+x\n`,
      );
      const result = await office.cli(
        ..."check greeter --case greeting --patch".split(" "),
        escape,
      );
      expect(result.code).toBe(1);
      const report: unknown = JSON.parse(result.stdout);
      expect(report).toMatchObject({
        apply: "invalid",
        cleanup: "removed",
        checks: [{ status: "did_not_run", reason: "patch_invalid" }, { status: "did_not_run" }, {}],
      });
      expect(result.stdout).toContain(message);
    }
    const missing = join(root, "missing.patch");
    symlinkSync("/nonexistent", missing);
    expect(
      (await office.cli("check", "greeter", "--case", "greeting", "--patch", missing)).code,
    ).toBe(1);
    expect(leftovers()).toEqual([]);
  },
  2 * minutes,
);

test(
  "the answering model is recorded apart from the one requested",
  async () => {
    expect((await build("other")).verdict.reasons).toEqual(["wrong_model"]);
    expect((await build("mixed")).verdict.reasons).toEqual(["mixed_models"]);
    const silent = await build("silent");
    expect(silent.build.model).toMatchObject({ status: "unknown", answered: [], source: null });
    expect(silent.verdict).toEqual({ eligible: true, reasons: [], flags: ["model_unknown"] });
  },
  2 * minutes,
);

test(
  "resources of a killed runner are removed by the next one",
  async () => {
    const own = ["--label", "office-evals.owner=" + process.pid + ":1"];
    execFileSync("docker", ["network", "create", "--internal", ...own, "office-evals-orphan"]);
    execFileSync("docker", ["create", "--network=office-evals-orphan", ...own, image, "true"]);
    await office.cli("check", "greeter", "--case", "greeting", "--unmodified");
    expect(leftovers()).toEqual([]);
  },
  minutes,
);

test(
  "the control command fails the unmodified start",
  async () => {
    const result = await office.cli("check", "greeter", "--case", "greeting", "--unmodified");
    expect(result.code).toBe(1);
    const report: unknown = JSON.parse(result.stdout);
    expect(report).toMatchObject({
      apply: "unmodified",
      checks: [{ status: "failed", tests: { ran: 2, failed: 1 } }, { status: "did_not_run" }, {}],
    });
  },
  minutes,
);
