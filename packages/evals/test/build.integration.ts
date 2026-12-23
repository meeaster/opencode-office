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
import { lensSessions } from "../src/adapters/lenses.ts";
import { questionDetails } from "../src/adapters/questions.ts";
import { listJobs, listRuns, store } from "../src/adapters/store.ts";
import { buildLaunch, validateBuild } from "../src/adapters/builds.ts";
import {
  prepare,
  prepareReview,
  reviewTemplate,
  trimReviewCache,
} from "../src/adapters/container.ts";
import { agentConfig } from "../src/adapters/opencode.ts";
import { claudeModelsKey } from "../src/adapters/pricing.ts";
import { eligibility, parseBuildRecord } from "../src/core/builds.ts";
import { parseCase, parseVariant } from "../src/core/parse.ts";
import { evalTemp, ownerMarker } from "../src/adapters/lifecycle.ts";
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
async function cleanOffice() {
  await trimReviewCache(join(root, "repos/greeter"), 0);
  rmSync(root, { recursive: true, force: true });
}
afterAll(cleanOffice);

const temporary = () =>
  existsSync(evalTemp)
    ? readdirSync(evalTemp).filter((name) => /^eval-(home|workspace)-/.test(name))
    : [];
function leftovers(owner?: string) {
  const cached = new Set(
    execFileSync("docker", ["image", "ls", "-q", "--filter", "label=office-evals.owner=cache"], {
      encoding: "utf8",
    }).split("\n"),
  );
  return [
    ["ps", "-a"],
    ["network", "ls"],
    ["image", "ls"],
  ].flatMap((list) =>
    execFileSync(
      "docker",
      [...list, "-q", "--filter", "label=office-evals.owner" + (owner ? "=" + owner : "")],
      {
        encoding: "utf8",
      },
    )
      .split("\n")
      .filter((id) => id && !cached.has(id)),
  );
}
const pair = (left: string, right: string) =>
  [left, right].map((value, i) => ({
    label: "AB"[i],
    patch: Buffer.from(`--- a/notes.md\n+++ b/notes.md\n@@ -1 +1 @@\n-Greets people.\n+${value}\n`),
  }));

test(
  "judges share only clean checkouts; order, inputs, edits and proof reads stay private",
  async () => {
    const dir = join(root, office.experiment);
    const c = parseCase(JSON.parse(readFileSync(join(dir, "cases/greeting.yaml"), "utf8")));
    if (!c.build) {
      throw Error("Expected the build fixture");
    }
    const build = c.build;
    const repo = join(root, "repos/greeter");
    const archive = await validateBuild(dir, { ...c, build });
    const original = pair("one", "two");
    const template = await reviewTemplate(repo, office.ref, build, archive, original);
    if (!archive) {
      throw Error("Expected the fixture dependencies");
    }
    const deps = readFileSync(archive);
    try {
      writeFileSync(archive, "different bytes");
      const changed = await validateBuild(dir, { ...c, build }).catch((error: unknown) => error);
      expect(String(changed)).toContain("the dependency archive changed");
    } finally {
      writeFileSync(archive, deps);
    }
    const judge = async (left: string, right: string) => {
      const order = pair(left, right);
      const source = await reviewTemplate(repo, office.ref, build, archive, order);
      expect(source.image).toBe(template.image);
      const room = await prepareReview(
        source,
        order,
        { "asked.json": JSON.stringify(left) },
        build.limits,
      );
      try {
        const agent = await room.open({
          hosts: ["provider.test"],
          egress: false,
          script: office.env.OFFICE_EVALS_SIMULATED_PROVIDER,
        });
        try {
          expect(
            await agent.text(`cd /work; ls -A; cat A/notes.md B/notes.md start/notes.md
test ! -e /home/session/previous; touch /home/session/previous reply.json
echo edited > A/notes.md; cat A/notes.md /evals/asked.json`),
          ).toBe(`A\nB\nstart\n${left}\n${right}\nGreets people.\nedited\n"${left}"`);
          expect(await room.read(["A/notes.md"])).toEqual(new Map([["A/notes.md", `${left}\n`]]));
        } finally {
          expect(await agent.dispose()).toBe("removed");
        }
      } finally {
        expect(await room.dispose()).toBe("removed");
      }
    };
    await judge("one", "two");
    await judge("two", "one");
    await judge("changed", "two");
    const invalid = await prepareReview(
      template,
      [{ label: "A", patch: Buffer.from("broken") }],
      {},
      build.limits,
    ).catch((error: unknown) => error);
    expect(invalid).toBeInstanceOf(Error);
    expect(String(invalid)).toContain("docker exec failed");
    const single = await reviewTemplate(repo, office.ref, build, archive, original.slice(0, 1));
    expect(single.image).not.toBe(template.image);
    const next = await reviewTemplate(repo, "HEAD", build, archive, original);
    expect(next.image).not.toBe(template.image);
    expect(Bun.spawnSync(["docker", "image", "inspect", template.image]).exitCode).not.toBe(0);
    const tag = execFileSync(
      "docker",
      ["image", "inspect", "--format", "{{index .RepoTags 0}}", next.image],
      { encoding: "utf8" },
    ).trim();
    execFileSync("docker", ["tag", single.image, tag]);
    const mismatch = await reviewTemplate(repo, "HEAD", build, archive, original).catch(
      (error: unknown) => error,
    );
    expect(String(mismatch)).toContain("Unexpected review cache image");
    execFileSync("docker", ["image", "rm", "--no-prune", next.image]);
    expect(leftovers(ownerMarker())).toEqual([]);
  },
  minutes,
);

async function build(
  scenario: string,
  caseId?: string,
  during?: (pid: number) => Promise<void>,
  fault?: string,
) {
  const library = join(root, "evals");
  const before = new Set(listRuns(library));
  const files = new Set(temporary());
  const child = office.start(scenario, caseId, fault);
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

for (const provider of ["openai", "claude-agent"]) {
  test(
    provider + " lead with a Go builder keeps both sign-ins and records both responses",
    async () => {
      const dir = mkdtempSync(join(root, "go-"));
      buildOffice(dir, image);
      const home = join(dir, "home");
      const child = Bun.spawn(
        [
          process.execPath,
          "--no-env-file",
          "--config=/dev/null",
          join(import.meta.dir, "go-builder.fixture.ts"),
          dir,
          provider,
        ],
        {
          env: {
            PATH: process.env.PATH,
            HOME: home,
            CLAUDE_CONFIG_DIR: join(dir, ".claude"),
            OPENCODE_DB: join(home, "host.db"),
            OFFICE_EVALS_SUBSCRIPTION_PROVIDERS: "opencode-go",
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [output, err, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect(code, err).toBe(0);
      const build = parseBuildRecord(JSON.parse(output).build);
      expect(build, output.slice(0, 2500)).toMatchObject({
        end: { status: "finished" },
        model: { status: "match" },
        roles: { violation: null, builder: { status: "match" } },
      });
      const usage = build.roles?.usage;
      if (!usage || !build.metrics) {
        throw Error("Missing role usage");
      }
      const cost = (row: typeof usage.builder) => row.estimatedCost + row.reportedCost;
      for (const role of [usage.orchestrator, usage.builder]) {
        expect(role.tokens.input).toBeGreaterThan(0);
        expect(cost(role)).toBeGreaterThan(0);
      }
      expect(usage.builder.byModel.map((m) => m.model)).toEqual([
        "opencode-go/deepseek-v4.1-flash#high",
      ]);
      expect(usage.orchestrator.byModel.map((m) => m.model)).toEqual([build.model.requested]);
      expect(usage.builder.tokens.input + usage.orchestrator.tokens.input).toBe(
        build.metrics.tokens.input,
      );
      expect(cost(usage.builder) + cost(usage.orchestrator)).toBeCloseTo(cost(build.metrics), 8);
      expect(leftovers()).toEqual([]);
    },
    minutes,
  );
}

test(
  "orchestrated build pins the child despite a model override and counts both roles",
  async () => {
    const b = await build("lead");
    expect(b.build.metrics?.byModel.map((m) => m.model).sort()).toEqual([
      "simulated/lead#medium",
      "simulated/worker#low",
    ]);
    expect(b.stderr).toContain("orchestrator lead; builder worker");
    expect(b.storage.spec().variants[0].environment).toMatchObject({ projectConfig: "inherit" });
    expect(b.build.roles?.shellChanges).toEqual([]);
    expect(b.patch).not.toContain("forbidden.ts");
    expect(b.verdict.reasons).toEqual([]);
    const roles = b.build.roles;
    if (!roles) {
      throw Error("Expected role evidence");
    }
    expect(roles.builder.status).toBe("match");
    expect(roles.usage.builder.tokens.input).toBeGreaterThan(0);
    expect(roles.usage.orchestrator.tokens.input + roles.usage.builder.tokens.input).toBe(
      b.build.metrics?.tokens.input ?? -1,
    );
    expect(roles.usage.orchestrator.reportedCost + roles.usage.builder.reportedCost).toBeCloseTo(
      b.build.metrics?.reportedCost ?? -1,
      8,
    );
    expect(b.storage.spec().variants[0].orchestration?.instruction).toContain("brief the builder");
    expect(b.patch).toContain("toUpperCase");
  },
  minutes,
);
test(
  "orchestrated build detects an untracked file written by the parent shell",
  async () => {
    const b = await build("leadwrite");
    expect(b.build.roles?.shellChanges).toEqual([
      { command: "touch other.ts", paths: ["other.ts"] },
    ]);
    expect(b.verdict.reasons).toEqual([]);
  },
  minutes,
);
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
      "+homes builder session ",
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

const plain =
  "grade --lenses --question builders --case greeting --bootstrap-usd 1 --budget 5".split(" ");
async function review(...args: Array<string>) {
  const preview = await office.cli(...plain, ...args, "--dry-run");
  const planId = /Plan ID: (\w+)/.exec(preview.stderr)?.[1];
  if (!planId) {
    throw Error(preview.stderr);
  }
  const files = new Set(temporary());
  const live = await office.cli(...plain, ...args, "--plan", planId);
  expect(leftovers()).toEqual([]);
  expect(temporary().filter((name) => !files.has(name))).toEqual([]);
  const library = join(root, "evals");
  const [{ builds }] = questionDetails(library);
  if (!builds) {
    throw Error("Expected build results");
  }
  const sessions = listRuns(library).flatMap((r) => lensSessions(library, r));
  const preview2: { requests: Array<{ key: string; builds: Record<string, string> }> } = JSON.parse(
    preview.stdout,
  );
  return { ...live, builds, sessions, requests: preview2.requests };
}

test(
  "judges work in the builds, and only reproductions we can repeat count as proven",
  async () => {
    const main = { root, office };
    root = mkdtempSync(join(tmpdir(), "eval-lens-"));
    office = buildOffice(root, image);
    try {
      const both = await build("success,crashy");
      expect(both.stderr).not.toContain("failed");
      expect(both.storage.builds().map((b) => eligibility(b.build, b.checks).eligible)).toEqual([
        true,
        true,
      ]);
      office.ask(["success", "crashy"], ["gpt-proofs", "claude-more"]);
      const { code, stderr, builds, sessions, requests } = await review();
      expect({ code, stderr }).toMatchObject({ code: 0 });
      // The two required judges see opposite orders.
      expect(Object.values(requests[0].builds)).toEqual(
        Object.values(requests[1].builds).reverse(),
      );
      expect(builds.judging).toMatchObject({ requests: 2, counted: 2, failed: 0 });
      const entry = (key: string) => builds.entries.find((e) => String(e.key) === key);
      const said = (key: string, judge: string) => {
        const found = entry(key)?.reviews.find((r) => String(r.judge.id) === judge);
        return {
          problems: found?.problems.map((p) => `${p.title}: ${p.statusReason}`),
          supports: Object.fromEntries(found?.scores.map((s) => [s.lens, s.support]) ?? []),
          quotes: found?.scores.every((s) => s.cites[0].verified),
        };
      };
      expect(said("crashy", "gpt-proofs")).toMatchObject({
        problems: [
          "Crashes without a name: proven",
          "Slow for long names: proven",
          "Corrupts the name: not_reproduced",
        ],
        // One of the two edge-case problems failed, so that score isn't fully supported.
        supports: { "edge-cases": "unproven", performance: "proven", simplicity: null },
        quotes: true,
      });
      expect(said("success", "gpt-proofs").problems).toEqual([
        "Greets undefined: also_on_start",
        "Claims a leak outright: prints_its_own_result",
        "Hides the words it prints: also_on_start",
      ]);
      expect(said("crashy", "claude-more").problems).toEqual([
        "Blames the wrong file: not_caused_by_cited_file",
        "Has no reproduction: no_reproduction",
        "Uses the judge's own copy: unusable_reproduction",
      ]);
      const [first] = sessions;
      if (first.status !== "completed" || !first.transcriptPath) {
        throw Error("Expected a finished session");
      }
      const slow = sessions.flatMap((s) =>
        s.status === "completed" ? Object.values(s.proofs ?? {}) : [],
      );
      expect(slow.find((p) => p.runs.length === 5)?.runs.map((r) => `${r.on} ${r.showed}`)).toEqual(
        ["build true", "build true", "build true", "start false", "emptied false"],
      );
      expect(builds.models.map((m) => [String(m.key), m.early])).toEqual([
        ["crashy", true],
        ["success", true],
      ]);
      expect(builds.sessions.map((s) => s.merge?.build?.includes("success"))).toEqual([true, true]);
      const run = first.unblind.A.split("/")[0];
      const kept = readdirSync(join(root, "evals/runs", run, "artifacts")).filter((f) =>
        f.startsWith("lens-"),
      );
      expect(kept).toHaveLength(2);
      expect(readFileSync(join(root, "evals/runs", run, "artifacts", kept[0]), "utf8")).toContain(
        "The reply is valid.",
      );

      // A lost proof can be repeated without asking a model again.
      const proofs = join(root, "evals/runs", run, "lens-proofs");
      rmSync(proofs, { recursive: true });
      expect(questionDetails(join(root, "evals"))[0].builds?.models[0].problems.proven).toBe(0);
      expect((await office.cli("check", run, "--reproductions")).code).toBe(0);
      expect(questionDetails(join(root, "evals"))[0].builds?.models[0].problems.proven).toBe(2);
      expect(leftovers()).toEqual([]);

      // Over the limit, not JSON: both replies are thrown away whole.
      office.ask(["success", "crashy"], ["gpt-nitpick", "claude-prose"]);
      const invalid = await review();
      expect(invalid.code).toBe(1);
      expect(invalid.builds.judging).toMatchObject({ requests: 4, counted: 0, failed: 2 });
      expect(invalid.builds.entries.every((e) => !e.reviews.length)).toBe(true);
      const reasons = invalid.builds.sessions.map((s) => s.lastFailure).join();
      expect(reasons).toContain("Expected at most 3 problems");
      expect(reasons).toContain("JSON");

      // The judge can edit its copies, but reaches no checks, names, history or network.
      office.ask(["success", "crashy"], ["gpt-slow", "claude-probe"]);
      const limited = await review("--timeout", "25");
      expect(limited.code).toBe(1);
      expect(limited.builds.sessions.find((s) => s.judge === "gpt-slow")).toMatchObject({
        status: "failed",
        lastFailure: "The judge ran out of time",
      });
      // Nobody knows what the cut-off session cost, so the next one waits for a new preview.
      expect(limited.stderr).toContain("cost isn't fully known");
      expect(limited.builds.sessions.find((s) => s.judge === "claude-probe")).toMatchObject({
        status: "waiting",
      });
      const next = await review("--timeout", "25");
      expect(next.code, next.stderr).toBe(0);
      const probe = next.builds.entries[0].reviews[0].scores[0];
      expect(probe.cites[0].verified).toBe(true);
      expect(JSON.parse(probe.reason)).toEqual({
        work: ["A", "B", "start"],
        commits: ["1", "1"],
        changed: expect.stringMatching(/\d files? changed/),
        startChanged: "",
        dependency: "export default 1;",
        editDependency: "refused",
        addDependency: "marker",
        others: true,
        hidden: "",
        reachable: [],
        caps: "CapEff:\t0000000000000000",
      });
    } finally {
      await cleanOffice();
      ({ root, office } = main);
    }
  },
  5 * minutes,
);

test(
  "a feature that starts OpenCode can't reach the OpenCode that runs its builder or judge",
  async () => {
    const main = { root, office };
    root = mkdtempSync(join(tmpdir(), "eval-serve-"));
    office = buildOffice(root, image);
    try {
      const built = await build("serves");
      expect(built.verdict.eligible).toBe(true);
      office.ask(["serves"], ["gpt-serves", "claude-serves"]);
      const { code, stderr, builds, sessions } = await review();
      expect({ code, stderr }).toMatchObject({ code: 0 });
      expect(builds.judging).toMatchObject({ requests: 2, counted: 2, failed: 0 });
      const paths = [
        built.build.sessionsPath,
        ...sessions.map((s) => (s.status === "corrupt" ? null : s.transcriptPath)),
      ];
      for (const path of paths) {
        const saved: { sessions: Array<{ messages: Array<{ parts: Array<object> }> }> } =
          JSON.parse(readFileSync(built.storage.path(path ?? ""), "utf8"));
        const messages = saved.sessions.flatMap((s) => s.messages);
        expect(JSON.stringify(messages)).not.toContain("The server restarted");
        const said = JSON.stringify(
          messages.flatMap((m) => m.parts.map((p) => ("state" in p ? p.state : null))),
        );
        // Its own server did run, on folders of its own.
        expect(said).toContain("No MCP servers configured");
        expect(said).toMatch(/db +\/(home\/builder|tmp)\//);
        expect(said).not.toMatch(/\/home\/session|OPENCODE_DB|OPENCODE_CONFIG|credentials/);
      }
    } finally {
      await cleanOffice();
      ({ root, office } = main);
    }
  },
  3 * minutes,
);

test(
  "a judge's reply is kept when its session breaks, and never counts",
  async () => {
    const main = { root, office };
    root = mkdtempSync(join(tmpdir(), "eval-kept-"));
    office = buildOffice(root, image);
    try {
      await build("success");
      const kept = (r: Awaited<ReturnType<typeof review>>) => {
        expect(r.code).toBe(1);
        expect(r.builds.judging).toMatchObject({ counted: 0 });
        const [first] = r.builds.sessions;
        expect(first.unused?.merge?.reason).toBe("It does the job without the extra file.");
        return first.lastFailure;
      };
      office.ask(["success"], ["gpt-breaks", "claude-single"]);
      expect(kept(await review())).toBe("The judge's session failed: provider error");
      // The container itself can't be stopped, so the session is never read back.
      office.ask(["success"], ["gpt-single", "claude-single"]);
      const preview = await office.cli(...plain, "--dry-run");
      const planId = /Plan ID: (\w+)/.exec(preview.stderr)?.[1] ?? "";
      const stuck = await office.cliWith({ fault: "cannot-stop" }, ...plain, "--plan", planId);
      expect(stuck.code).toBe(1);
      const library = join(root, "evals");
      const [saved] = listRuns(library)
        .flatMap((r) => lensSessions(library, r))
        .filter((s) => s.status === "failed" && s.judge.id === "gpt-single");
      expect(saved).toMatchObject({ rawResponse: expect.stringContaining('"merge"') });
      expect(leftovers()).toEqual([]);
    } finally {
      await cleanOffice();
      ({ root, office } = main);
    }
  },
  3 * minutes,
);

test(
  "a container that never started settles nothing and is tried again",
  async () => {
    const main = { root, office };
    root = mkdtempSync(join(tmpdir(), "eval-start-"));
    office = buildOffice(root, image);
    try {
      const { run, storage } = await build("crashy");
      const check = async (fault: string) => {
        const { stdout } = await office.cliWith({ fault }, "check", run);
        const [{ checks }] = JSON.parse(stdout);
        return `${checks[0].status} ${checks[0].reason}`;
      };
      expect(await check("never-starts 1")).toBe("did_not_run runner_error");
      // The tests passed. Docker's client lost the container before it could say so.
      expect(await check("loses-connection 1")).toBe("passed null");
      expect(storage.builds()[0].checks?.checks[0].exitCode).toBe(0);

      office.ask(["crashy"], ["gpt-proofs", "claude-single"]);
      const library = join(root, "evals");
      const verdicts = () =>
        questionDetails(library)[0]
          .builds?.entries[0].reviews.find((r) => r.judge.id === "gpt-proofs")
          ?.problems.map((p) => p.statusReason);
      const preview = await office.cli(...plain, "--dry-run");
      const planId = /Plan ID: (\w+)/.exec(preview.stderr)?.[1] ?? "";
      // First the build itself, whose Docker error even holds the claimed symptom. Then the start,
      // after three slow runs of the build.
      await office.cliWith({ fault: "never-starts 1,5" }, ...plain, "--plan", planId);
      expect(verdicts()).toEqual(["rerun_failed", "rerun_failed", "not_reproduced"]);
      // Now the first problem's last control.
      const again = ["check", run, "--reproductions"];
      await office.cliWith({ fault: "never-starts 3" }, ...again);
      expect(verdicts()).toEqual(["rerun_failed", "proven", "not_reproduced"]);
      expect((await office.cli(...again)).code).toBe(0);
      expect(verdicts()).toEqual(["proven", "proven", "not_reproduced"]);
      expect(leftovers()).toEqual([]);
    } finally {
      await cleanOffice();
      ({ root, office } = main);
    }
  },
  4 * minutes,
);

test(
  "a build whose usage was lost is saved, charged, shown again and part of what a build cost",
  async () => {
    const main = { root, office };
    root = mkdtempSync(join(tmpdir(), "eval-usage-"));
    office = buildOffice(root, image);
    try {
      const library = join(root, "evals");
      const command = (first: string) =>
        `${first} --case greeting --bootstrap-usd 1 --budget 5`.split(" ");
      const lost = await build("success,unchanged", undefined, undefined, "cannot-stop");
      expect(lost.code).toBe(1);
      expect(lost.stderr).toContain("its whole reservation counts as spent");
      expect(lost.build).toMatchObject({
        end: { status: "failed", reason: "runner_error" },
        metrics: null,
        patch: { status: "unavailable" },
      });
      // Nothing starts after a cost nobody knows.
      expect(lost.storage.trials()).toHaveLength(1);
      const shown = [{ run: lost.run, costUsd: null, end: "failed" }];
      const fresh = await office.cli(...command("run greeter --variants success"), "--dry-run");
      expect(JSON.parse(fresh.stdout)).toMatchObject([{ rep: 2, attemptsBefore: shown }]);
      const resume = command(`run --resume ${lost.run} --variants success`);
      const preview = await office.cli(...resume, "--dry-run");
      expect(JSON.parse(preview.stdout)).toMatchObject([{ rep: 1, attemptsBefore: shown }]);
      const planId = /Plan ID: (\w+)/.exec(preview.stderr)?.[1] ?? "";
      expect((await office.cli(...resume, "--plan", planId)).code).toBe(0);
      const [saved] = lost.storage.builds();
      expect(saved.build.end).toEqual({ status: "finished" });
      expect(saved.earlier).toEqual([lost.build]);
      office.ask(["success"], ["gpt-single", "claude-single"]);
      expect(questionDetails(library)[0].builds?.entries[0]).toMatchObject({
        outcome: "passed",
        cost: { usd: expect.any(Number), partial: true },
      });

      // The build itself survives when only its sessions can't be read.
      const unread = await build("crashy", undefined, undefined, "cannot-copy-sessions");
      expect(unread.build).toMatchObject({ end: { status: "finished" }, patch: { files: 2 } });
      expect(unread.stderr).toContain("its whole reservation counts as spent");
      const next = await office.cli(...command("run greeter --variants crashy"), "--dry-run");
      expect(JSON.parse(next.stdout)).toMatchObject([
        { attemptsBefore: [{ run: unread.run, costUsd: null, end: "finished" }] },
      ]);
      const done = await office.cli(...command(`run --resume ${unread.run}`), "--dry-run");
      expect(JSON.parse(done.stdout)).toEqual([]);
      expect(done.stderr).toContain(`Cost unknown: ${unread.run} greeting__crashy__rep-1`);
    } finally {
      await cleanOffice();
      ({ root, office } = main);
    }
  },
  4 * minutes,
);

test(
  "a build doesn't start with other versions than this machine's",
  async () => {
    const bin = mkdtempSync(join(root, "versions-"));
    writeFileSync(join(bin, "claude"), "#!/bin/sh\necho '1.0.0 (Claude Code)'\n", { mode: 0o755 });
    office.setups("success");
    const args = "run greeter --case greeting --variants success --bootstrap-usd 1 --budget 5";
    const preview = await office.cli(...args.split(" "), "--dry-run");
    const planId = /Plan ID: (\w+)/.exec(preview.stderr)?.[1] ?? "";
    const before = listRuns(join(root, "evals"));
    const refused = await office.cliWith({ path: bin }, ...args.split(" "), "--plan", planId);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toMatch(/Claude Code is [\d.]+ in the build image and 1\.0\.0 here/);
    expect(refused.stderr).not.toContain("OpenCode is");
    const [run] = listRuns(join(root, "evals")).filter((r) => !before.includes(r));
    // Nothing was asked of a model, so there is no build and no unknown cost.
    expect(store(join(root, "evals"), run).builds()).toEqual([]);
    expect(leftovers()).toEqual([]);
  },
  minutes,
);

test(
  "a session needs one passing build, and interrupting it leaves nothing behind",
  async () => {
    const main = { root, office };
    root = mkdtempSync(join(tmpdir(), "eval-lens-"));
    office = buildOffice(root, image);
    try {
      await build("wrong");
      office.ask(["wrong"], ["gpt-single", "claude-single"]);
      const none = await office.cli(...plain, "--dry-run");
      expect(JSON.parse(none.stdout)).toMatchObject({
        requests: [],
        notRequested: { ineligibleBuilds: [{ reasons: ["essential_failed"] }] },
      });
      await build("success");
      office.ask(["wrong", "success"], ["gpt-single", "claude-single"]);
      const one = await review();
      expect(one.code).toBe(0);
      expect(one.builds.sessions.map((s) => s.builds.length)).toEqual([1, 1]);
      expect(one.builds.models.map((m) => [String(m.key), m.lenses[0].judges[0].mean])).toEqual([
        ["success", 5],
        ["wrong", null],
      ]);

      office.ask(["success"], ["gpt-slow", "claude-slow"]);
      const preview = await office.cli(...plain, "--dry-run");
      const planId = /Plan ID: (\w+)/.exec(preview.stderr)?.[1] ?? "";
      const child = office.spawn(...plain, "--plan", planId);
      while (
        !execFileSync("docker", ["ps", "-q", "--filter", "label=office-evals.owner"], {
          encoding: "utf8",
        })
          .split("\n")
          .filter(Boolean)
          .some((container) => {
            try {
              return execFileSync("docker", ["top", container], { encoding: "utf8" }).includes(
                "sleep 300",
              );
            } catch {
              return false;
            }
          })
      ) {
        await Bun.sleep(300);
      }
      const library = join(root, "evals");
      const [job] = listJobs(library).running;
      child.kill("SIGINT");
      expect(await child.exited).not.toBe(0);
      expect(leftovers()).toEqual([]);
      expect(job.questions.map(String)).toEqual(["builders"]);
      const planned: { requests: Array<{ key: string }> } = JSON.parse(preview.stdout);
      expect(planned.requests.map((r) => r.key)).toContain(job.votes.running[0].lensKey ?? "");
      const stopped = listRuns(library)
        .flatMap((r) => lensSessions(library, r))
        .filter((s) => s.status !== "completed");
      expect(stopped.map((s) => s.status)).toContain("interrupted");
      expect(stopped.every((s) => s.status === "interrupted")).toBe(true);
    } finally {
      await cleanOffice();
      ({ root, office } = main);
    }
  },
  3 * minutes,
);

test(
  "no model is offered web search or fetch",
  async () => {
    const check = { id: "any", behavior: "x", essential: true, tests: 1, command: "true" };
    const spec = parseCase({
      id: "web",
      prompt: "x",
      workspace: [{ repo: "greeter", ref: office.ref }],
      build: { image, limits: { timeoutSeconds: 60, memoryMiB: 2048, cpus: 2 }, checks: [check] },
    }).build;
    if (!spec) {
      throw Error("Expected a build case");
    }
    const prepared = await prepare(join(root, "repos/greeter"), office.ref, spec);
    const offered = async (from: string, model: string, settings: unknown) => {
      const args = ["_", model, JSON.stringify(settings), claudeModelsKey];
      const child = Bun.spawn(
        [
          ..."docker run --rm -i --network=none --user=1000:1000 -e HOME=/tmp -w /tmp".split(" "),
          ...["--tmpfs", "/work/repo:uid=1000", from, "sh", "-c"],
          'cat > web.mjs; exec bun web.mjs "$@"',
          ...args,
        ],
        { stdin: Bun.file(join(import.meta.dir, "web-tools.fixture.mjs")), stdout: "pipe" },
      );
      type Capture = {
        tools: Array<string>;
        child: Array<string>;
        types: Array<string>;
        mentions: boolean;
        log: string;
      };
      const result: { opencode: Capture; direct: Capture } = JSON.parse(
        await new Response(child.stdout).text(),
      );
      return result;
    };
    try {
      for (const model of ["openai/gpt-6.1-terra#medium", "claude-agent/opus#medium"]) {
        const variant = parseVariant({
          id: "web",
          model,
          environment: {
            kind: "minimal",
            skills: [],
            instructions: [],
            mcps: [],
            projectConfig: "inherit",
          },
        });
        // What a launch really writes, which once dropped the restrictions.
        const settings: unknown = JSON.parse(agentConfig(buildLaunch(root, variant), []));
        const { opencode, direct } = await offered(prepared.image, model, settings);
        expect(opencode, opencode.log).toMatchObject({
          mentions: false,
          answered: true,
          fetched: false,
        });
        // A search the provider runs itself would be a tool of another type.
        expect(["function", "custom"]).toEqual(expect.arrayContaining(opencode.types));
        expect(opencode.tools.join()).toContain("execute");
        const pair = parseVariant({
          ...variant,
          builder: model.startsWith("openai/")
            ? "claude-agent/opus#medium"
            : "openai/gpt-6.1-terra#medium",
          environment: { ...variant.environment, projectConfig: "disable" },
        });
        const team = await offered(prepared.image, model, buildLaunch(root, pair).settings);
        expect(team.opencode.tools.join(), team.opencode.log).toContain("subagent");
        expect(team.opencode.tools.join()).not.toMatch(
          /write|edit|patch|websearch|webfetch|\bAgent\b|\bTask\b/i,
        );
        expect(team.opencode.child.join(), JSON.stringify(team.opencode)).toMatch(/execute/);
        expect(team.opencode.child.join()).not.toMatch(
          /subagent|websearch|webfetch|\bAgent\b|\bTask\b/i,
        );
        // The same capture does see them in an unrestricted container.
        const open = await offered(image, model, {
          permissions: [{ action: "*", resource: "*", effect: "allow" }],
        });
        expect(open.opencode, open.opencode.log).toMatchObject({ mentions: true, fetched: true });
        if (direct) {
          expect(direct.tools.length, direct.log).toBeGreaterThan(0);
          expect([direct.mentions, open.direct.mentions]).toEqual([false, true]);
        }
      }
    } finally {
      await prepared.dispose();
    }
  },
  3 * minutes,
);

const sleeping = async () => {
  const inside = () =>
    leftovers().some((id) => {
      try {
        return execFileSync("docker", ["top", id], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        }).includes("sleep 300");
      } catch {
        return false;
      }
    });
  while (!inside()) {
    await Bun.sleep(300);
  }
};
test(
  "the next command cleans up after a killed runner and shows what may have been paid",
  async () => {
    const main = { root, office };
    root = mkdtempSync(join(tmpdir(), "eval-kill-"));
    office = buildOffice(root, image);
    const homes = new Set(temporary());
    const added = () => temporary().filter((name) => !homes.has(name));
    try {
      const library = join(root, "evals");
      const builder = office.start("slow");
      await sleeping();
      const preview =
        "run greeter --case greeting --variants slow --bootstrap-usd 1 --budget 5 --dry-run".split(
          " ",
        );
      const running = [leftovers(), added()];
      expect(running.every((list) => list.length > 0)).toBe(true);
      // Another command leaves a live run alone.
      expect(JSON.parse((await office.cli(...preview)).stdout)[0].attemptsBefore).toBeUndefined();
      expect([leftovers(), added()]).toEqual(running);
      builder.kill("SIGKILL");
      await builder.exited;
      expect(leftovers().length).toBeGreaterThan(0);

      const [run] = listRuns(library);
      const next = await office.cli(...preview);
      expect(next.stderr).toContain(`cost unknown: ${run} greeting__slow__rep-1`);
      expect([leftovers(), added()]).toEqual([[], []]);
      expect(JSON.parse(next.stdout)).toMatchObject([
        { attemptsBefore: [{ run, costUsd: null, end: "interrupted" }] },
      ]);
      expect(store(library, run).trials()[0].outcome).toMatchObject({
        status: "failed",
        reason: "interrupted",
      });
      // Killed again on resume: both may have been paid for, so both are shown.
      const args = `run --resume ${run} --case greeting --bootstrap-usd 1 --budget 5`.split(" ");
      const resume = await office.cli(...args, "--dry-run");
      expect(JSON.parse(resume.stdout)[0].attemptsBefore).toHaveLength(1);
      const second = office.spawn(
        ...args,
        "--plan",
        /Plan ID: (\w+)/.exec(resume.stderr)?.[1] ?? "",
      );
      await sleeping();
      second.kill("SIGKILL");
      await second.exited;
      for (const command of [preview, [...args, "--dry-run"]]) {
        const [cell] = JSON.parse((await office.cli(...command)).stdout);
        expect(cell.attemptsBefore).toMatchObject([
          { run, costUsd: null, end: "interrupted" },
          { run, costUsd: null, end: "interrupted" },
        ]);
      }

      await build("success");
      office.ask(["success"], ["gpt-slow", "claude-slow"]);
      const planId = /Plan ID: (\w+)/.exec((await office.cli(...plain, "--dry-run")).stderr)?.[1];
      const judge = office.spawn(...plain, "--plan", planId ?? "");
      await sleeping();
      judge.kill("SIGKILL");
      await judge.exited;
      const again = await office.cli(...plain, "--dry-run");
      expect([leftovers(), added()]).toEqual([[], []]);
      expect(JSON.parse(again.stdout).notRequested.failedBefore).toMatchObject([
        { status: "interrupted", costUsd: null },
      ]);
    } finally {
      await cleanOffice();
      ({ root, office } = main);
    }
  },
  4 * minutes,
);
