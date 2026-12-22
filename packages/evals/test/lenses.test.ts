import { expect, test } from "bun:test";
import { appendFileSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openAttempt, recordKilled } from "../src/adapters/attempts.ts";
import { killedBuild } from "../src/adapters/builds.ts";
import {
  acceptMentions,
  buildDetail,
  keeper,
  killedSession,
  sessionRecord,
  sessionQuote,
  stillNeeded,
} from "../src/adapters/lenses.ts";
import { buildJudges, questionDetails } from "../src/adapters/questions.ts";
import { store } from "../src/adapters/store.ts";
import { buildResults, formatBuildResults, withBuildResults } from "../src/core/build-results.ts";
import { promptVersion } from "../src/core/blind.ts";
import { judgeProof, reproductionFault, showed } from "../src/core/lens-proof.ts";
import type { ProofRun } from "../src/core/lens-proof.ts";
import { parseReply, quoted } from "../src/core/lens-reply.ts";
import type { Shows } from "../src/core/lens-reply.ts";
import { lensOrder } from "../src/core/lens-sessions.ts";
import { lenses } from "../src/core/lenses.ts";
import { pairVersion } from "../src/core/pairs.ts";
import { id, parseCase, parsePanel } from "../src/core/parse.ts";
import { maskIdentity, parsePatch } from "../src/core/patch.ts";
import { parseQuestion } from "../src/core/question-schema.ts";
import { evaluateQuestion } from "../src/core/questions.ts";
import { createEvalApi } from "../src/core/web-api.ts";
import { clumsy, demoOffice, good, lensOffice, lensReply } from "./lenses.fixture.ts";
import type { Session } from "./lenses.fixture.ts";

type Office = ReturnType<typeof lensOffice>;
function results(o: Office) {
  const { q, catalog } = o.input();
  const detail = withBuildResults(evaluateQuestion(q, o.runs(), catalog), o.runs(), catalog);
  if (!detail.builds) {
    throw Error("Expected build results");
  }
  return { ...detail, builds: detail.builds };
}
function pairOf(o: Office, rep = 1, caseId = "shout") {
  o.build({ caseId, rep, variant: "terra", files: good });
  o.build({ caseId, rep, variant: "opus", files: clumsy });
}
const isClumsy = (patch: string) => patch.includes("doShout");
const content = (s: Session) =>
  lensReply(s, (patch) => (isClumsy(patch) ? { score: 3 } : { score: 5 }));
const model = (o: Office, key: string) => {
  const found = results(o).builds.models.find((m) => String(m.key) === key);
  if (!found) {
    throw Error("Missing model");
  }
  return found;
};
test("a patch is read by hunk size, so code that looks like a header stays content", () => {
  using o = lensOffice();
  o.build({
    variant: "terra",
    files: {
      "src/text.ts": null,
      "a dir/é.ts": "diff --git a/x b/x\n@@ -1 +1 @@\n--- a/x\n",
      "src/greet.ts": "one\ntwo",
    },
  });
  const patch = o.runs()[0].builds?.[0].build.patch;
  if (patch?.status !== "saved") {
    throw Error("Expected a patch");
  }
  const files = parsePatch(
    readFileSync(join(o.root, "runs/1797800000000-builds", patch.path), "utf8"),
  );
  expect(
    files.map(({ path, status, added, removed }) => ({ path, status, added, removed })),
  ).toEqual([
    { path: "a dir/é.ts", status: "added", added: 3, removed: 0 },
    { path: "src/greet.ts", status: "modified", added: 2, removed: 5 },
    { path: "src/text.ts", status: "deleted", added: 0, removed: 1 },
  ]);
  expect(() => parsePatch("I changed greet.ts")).toThrow();
});

test("comments and prose that sign the work are masked; code and names stay and are reported", () => {
  const body = [
    "// Generated with Claude Code",
    "// TODO(opus): tidy up",
    "// As an AI assistant, I kept this simple.",
    " * Co-Authored-By: Someone <someone@example.invalid>",
    'const providers = ["openai", "anthropic"];',
    // Rewriting a line of code could break the build a judge runs.
    'log("Generated with Claude"); // by Claude',
    "// Rendered with the shared helper",
    "const opusculum = 1;",
  ];
  const added = (path: string) =>
    `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${body.length} @@\n${body.map((l) => "+" + l).join("\n")}\n`;
  const { text, leaks } = maskIdentity(added("a.ts"), ["opus"]);
  expect(leaks.map((l) => l.action)).toEqual([
    "masked",
    "masked",
    "masked",
    "masked",
    "mention",
    "mention",
  ]);
  expect(text).toContain("+// [attribution removed]\n+// [attribution removed]\n");
  for (const line of body.slice(4)) {
    expect(text).toContain("+" + line);
  }
  expect(parsePatch(text)[0].added).toBe(body.length);
  const prose = maskIdentity(added("claude-notes.md"), ["opus"]).leaks;
  expect(prose[0]).toMatchObject({ text: "claude-notes.md", action: "mention" });
  expect(prose.filter((l) => l.action === "masked")).toHaveLength(5);
});

const asked = {
  labels: ["A", "B"],
  lenses: [
    { id: "simplicity", needsProblem: false },
    { id: "performance", needsProblem: true },
  ],
  changed: { A: ["a.ts"], B: ["b.ts"] },
};
const claim = {
  id: "A1",
  lens: "simplicity",
  title: "Crashes",
  who: "Everyone",
  likelihood: "likely",
  cost: "Their work",
  path: "a.ts",
  quote: "real code",
  reproduction: { command: "sh run.sh", shows: { output: "TypeError" } },
};
const scored = (label: string, score: unknown = 5, problems: Array<string> = []) => ({
  score,
  reason: "Because.",
  cites: [{ in: label, path: "a.ts", quote: "real code" }],
  problems,
});
const said = (label: string, problems: Array<object> = [], scores: object = {}) => ({
  scores: { simplicity: scored(label), performance: scored(label), ...scores },
  problems,
});
const merge = { build: "A", reason: "Smaller." };
const read = (value: unknown) => parseReply(value, asked, (c) => c.quote === "real code");

test("a reply is read whole or not at all", () => {
  const slow = { slowerThanMs: 2000, size: "10,000 files" };
  const ok = read({
    builds: {
      A: said("A", [claim], { simplicity: scored("A", 2, ["A1"]) }),
      B: said("B", [], { performance: { ...scored("B", "can't tell"), cites: [] } }),
    },
    merge: { ...merge, build: "none" },
  });
  expect(ok.builds[0].scores[0]).toMatchObject({ score: 2, problems: ["A1"] });
  expect(ok.builds[1].scores[1].score).toBeNull();
  expect(ok.merge.build).toBeNull();
  const invented = [{ in: "A", path: "a.ts", quote: "invented" }];
  for (const [bad, message] of [
    [
      said(
        "A",
        [1, 2, 3, 4].map((n) => ({ ...claim, id: "A" + n })),
      ),
      "at most 3 problems",
    ],
    [said("A", [claim, claim]), "share an id"],
    [said("A", [{ ...claim, id: "B1" }]), "such as A1"],
    [said("A", [{ ...claim, path: "other.ts" }]), "not a file this build changed"],
    [said("A", [{ ...claim, who: " " }]), "nonempty who"],
    [said("A", [{ ...claim, likelihood: "maybe" }]), "likelihood"],
    [said("A", [{ ...claim, cost: undefined }]), "builds.A.problems[0]"],
    [
      said("A", [{ ...claim, reproduction: { command: "x", shows: slow } }]),
      "builds.A.problems[0].shows",
    ],
    [
      said("A", [
        {
          ...claim,
          lens: "performance",
          reproduction: { command: "x", shows: { output: "slow" } },
        },
      ]),
      "builds.A.problems[0].shows",
    ],
    [said("A", [], { simplicity: scored("A", 6) }), "whole score"],
    [said("A", [], { simplicity: scored("A", 3.5) }), "whole score"],
    [said("A", [], { simplicity: scored("A", 2, ["A1"]) }), "Unknown problem A1"],
    [said("A", [claim], { simplicity: scored("A", 5, ["A1"]) }), "below 5"],
    [said("A", [claim], { simplicity: scored("A", 3) }), "List A1 under this score"],
    [said("A", [], { performance: scored("A", 3) }), "name the problem"],
    [said("A", [], { simplicity: { ...scored("A"), cites: [] } }), "at least one quote"],
    [
      said("A", [], { simplicity: { ...scored("A"), cites: [{ ...invented[0], in: "B" }] } }),
      "quote in A",
    ],
    [said("A", [], { extra: scored("A") }), "Unexpected field"],
    [{ scores: { simplicity: scored("A") }, problems: [] }, "Missing performance"],
    [
      said("A", [], {
        simplicity: { ...scored("A"), cites: invented },
        performance: { ...scored("A"), cites: invented },
      }),
      "None of the quotes",
    ],
  ] as const) {
    expect(() => read({ builds: { A: bad, B: said("B") }, merge })).toThrow(message);
  }
  expect(() => read({ builds: { A: said("A") }, merge })).toThrow("Missing B");
  expect(() => read({ builds: { A: said("A"), B: said("B") } })).toThrow("Missing merge");
  expect(() =>
    read({ builds: { A: said("A"), B: said("B") }, merge: { ...merge, build: "C" } }),
  ).toThrow("merge");
  expect(quoted("const a = 1;\n  return a;", "const a = 1; return a;")).toBe(true);
  expect(quoted("const a = 1;", "a")).toBe(false);
});

test("a problem is proven only by what the runner saw, on this build alone", () => {
  const crash: Shows = { output: "TypeError: x" };
  const slow: Shows = { slowerThanMs: 1000, size: "10,000 files" };
  const run = (on: ProofRun["on"], shown: boolean): ProofRun => ({
    on,
    showed: shown,
    exitCode: 0,
    timedOut: false,
    wallMs: 5,
    output: "",
  });
  expect(judgeProof(crash, [])).toBe("build");
  expect(judgeProof(crash, [run("build", false)])).toBe("not_reproduced");
  expect(judgeProof(crash, [run("build", true)])).toBe("start");
  expect(judgeProof(crash, [run("build", true), run("start", true)])).toBe("also_on_start");
  const both = [run("build", true), run("start", false)];
  expect(judgeProof(crash, both)).toBe("emptied");
  expect(judgeProof(crash, [...both, run("emptied", true)])).toBe("not_caused_by_cited_file");
  expect(judgeProof(crash, [...both, run("emptied", false)])).toBe("proven");
  // One slow run can be chance.
  expect(judgeProof(slow, [run("build", true)])).toBe("build");
  expect(judgeProof(slow, [run("build", true), run("build", false)])).toBe("not_reproduced");
  const seen = { timedOut: false, wallMs: 900, output: "at y\nTypeError:  x\n" };
  expect(showed(crash, seen)).toBe(true);
  expect(showed(slow, seen)).toBe(false);
  expect(showed(slow, { ...seen, timedOut: true })).toBe(true);
  const file = (text: string) => [{ path: "run.sh", text }];
  expect(reproductionFault(crash, "sh run.sh", file("echo 'TypeError: x'"))).toBe(
    "prints_its_own_result",
  );
  expect(reproductionFault(crash, "echo TypeError: x", [])).toBe("prints_its_own_result");
  expect(reproductionFault(crash, "bun /work/A/a.ts", [])).toBe("unusable_reproduction");
  expect(reproductionFault(crash, "sh run.sh", null)).toBe("unusable_reproduction");
  expect(reproductionFault(crash, "sh run.sh", file('bun "$EVAL_REPO/a.ts"'))).toBeNull();
});

test("judges get the request, the lenses and the builds in opposite orders, and nothing about the builders", async () => {
  using o = lensOffice();
  pairOf(o);
  const { sessions, outcomes } = await o.judge(content);
  expect(outcomes).toEqual([true, true]);
  const [first, second] = sessions;
  expect(isClumsy(first.patches.A)).toBe(isClumsy(second.patches.B));
  expect(isClumsy(first.patches.A)).not.toBe(isClumsy(second.patches.A));
  for (const { prompt, asked: given } of sessions) {
    expect(prompt).toContain("Add a shout command (shout)");
    for (const lens of lenses) {
      expect(prompt).toContain(lens.anchors[0]);
    }
    expect(prompt + JSON.stringify(given)).not.toMatch(
      /private|terra|opus|sonnet|claude|gpt|openai|1797800000000|rep-|essential|Prints upper case|Has help text|\$0/i,
    );
  }
  expect(first.asked.changed.A).toHaveLength(1);
  const { builds } = results(o);
  expect(builds.judging).toMatchObject({ requests: 2, counted: 2 });
  expect(builds.judges.map((j) => j.displayName)).toEqual([
    "Astra 6.3 · medium",
    "Opus 5.6 · medium",
  ]);
  // Labels are resolved to the same build whatever the order was.
  expect(model(o, "terra").lenses[0].judges.map((j) => [j.mean, j.sameFamily])).toEqual([
    [5, true],
    [5, false],
  ]);
  expect(model(o, "opus").lenses[0].judges.map((j) => [j.mean, j.sameFamily])).toEqual([
    [3, false],
    [3, true],
  ]);
  expect(model(o, "terra").mergePicks).toMatchObject([
    { picked: 1, sessions: 1 },
    { picked: 1, sessions: 1 },
  ]);
  expect(o.plan().requests).toEqual([]);
});

test("an extra judge's saved reviews count, but no session is asked of it", async () => {
  using o = lensOffice();
  const file = join(o.root, "panels/pair.yaml");
  const pair = parsePanel(JSON.parse(readFileSync(file, "utf8")));
  const extra = { id: id("glm"), model: "opencode-go/glm-5.4#high" };
  const panel = (value: Partial<typeof pair>) =>
    writeFileSync(file, JSON.stringify({ ...pair, ...value }));
  panel({ judges: [...pair.judges, extra] });
  pairOf(o);
  await o.judge(content);
  panel({ alsoCount: [extra] });
  expect(model(o, "opus").lenses[0].judges.map((j) => `${j.judge} ${j.mean}`)).toEqual([
    "astra 3",
    "opus 3",
    "glm 3",
  ]);
  pairOf(o, 2);
  const { sessions } = await o.judge(content);
  expect(sessions.map((s) => s.model).sort()).toEqual([
    "claude-agent/opus#medium",
    "openai/gpt-6.3-astra#medium",
  ]);
  // Two fully judged builds, although the extra judge saw only one of them.
  expect(model(o, "opus").early).toBe(false);
  panel({ judges: pair.judges.slice(0, 1), alsoCount: pair.judges.slice(1) });
  expect(results(o).builds.problem).toContain("a GPT judge and a Claude judge");
});

test("the first build shown rotates across features, rounds and judges", () => {
  const five = ["a", "b", "c", "d", "e"];
  expect(lensOrder(five, 1, 3)).toEqual(lensOrder(five, 0, 3).reverse());
  const firsts = (seat: number) => five.map((_, turn) => lensOrder(five, seat, turn)[0]).sort();
  expect(firsts(0)).toEqual(five);
  expect(firsts(1)).toEqual(five);
  expect(lensOrder(["a"], 1, 4)).toEqual(["a"]);
});

test("scores stay the judge's own, and one lowered by an unproven problem says so", async () => {
  for (const [proof, status, support] of [
    ["proven", "proven", "proven"],
    ["not_reproduced", "not_reproduced", "unproven"],
    ["also_on_start", "not_proven", "unproven"],
  ] as const) {
    using o = lensOffice();
    pairOf(o);
    await o.judge((s) => ({
      ...lensReply(s, (patch) =>
        isClumsy(patch)
          ? {
              scores: { "edge-cases": 2, tests: s.model.startsWith("openai") ? 5 : 3 },
              problem: { lens: "edge-cases", reproduced: true },
            }
          : {},
      ),
      proof,
    }));
    const opus = model(o, "opus");
    const edge = opus.lenses.find((l) => l.lens === "edge-cases")?.judges[0];
    expect(edge).toMatchObject({
      mean: support === "unproven" ? null : 2,
      scores: [{ score: 2, support }],
      unproven: support === "unproven" ? 1 : 0,
    });
    expect(opus.problems[status]).toBe(2);
    const { builds } = results(o);
    expect(builds.disagreements).toMatchObject([
      { lens: "tests", gap: 2, scores: [{ score: 5 }, { score: 3 }] },
    ]);
    expect(formatBuildResults(builds).join("\n").includes("2*")).toBe(support === "unproven");
    const [run] = o.runs();
    const page = buildDetail(o.root, run, "shout__opus__rep-1", o.cases());
    expect(page?.reviews[0].problems[0].reproduction).toMatchObject({
      command: "sh run.sh",
      files: [{ path: "run.sh" }],
      runs: [{ on: "build" }],
    });
    expect(JSON.stringify(builds)).not.toContain("run.sh");
  }
});

test("a score lowered by an unproven problem is shown but never averaged or compared", async () => {
  using o = lensOffice();
  pairOf(o);
  pairOf(o, 2);
  await o.judge((s) => ({
    ...lensReply(s, (patch) =>
      isClumsy(patch)
        ? {
            scores: { "edge-cases": s.model.startsWith("openai") ? 1 : 4 },
            problem: { lens: "edge-cases", reproduced: s.model.startsWith("openai") },
          }
        : {},
    ),
    proof: "not_reproduced",
  }));
  const edge = model(o, "opus").lenses.find((l) => l.lens === "edge-cases");
  expect(edge).toMatchObject({
    disagreements: 0,
    judges: [
      { mean: null, builds: 0, cantTell: 0, unproven: 2 },
      { mean: null, builds: 0, unproven: 2 },
    ],
  });
  expect(edge?.judges[0].scores.map((s) => [s.score, s.support])).toEqual([
    [1, "unproven"],
    [1, "unproven"],
  ]);
  const { builds } = results(o);
  expect(builds.disagreements).toEqual([]);
  expect(formatBuildResults(builds).join("\n")).toContain("1* 1*");
});
test("a problem that couldn't be rerun is shown as not rerun", async () => {
  using o = lensOffice();
  pairOf(o);
  const { warnings, outcomes } = await o.judge((s) => ({
    ...lensReply(s, () => ({
      scores: { "edge-cases": 2 },
      problem: { lens: "edge-cases", reproduced: true },
    })),
    unprovable: true,
  }));
  expect(outcomes).toEqual([true, true]);
  expect(warnings).toHaveLength(4);
  const review = results(o).builds.entries[0].reviews[0];
  expect(review.problems[0]).toMatchObject({ status: "not_proven", statusReason: "not_rerun" });
});

test("a build page keeps every judge on the same side and tells former judges apart", async () => {
  using o = lensOffice();
  pairOf(o);
  // The second judge answers first, so the order of the sessions differs from the panel's.
  const first = o.plan().requests.find((r) => r.plan.judge.model.startsWith("claude"));
  await o.judge(content, [first?.lens.key ?? ""]);
  const page = () => {
    const [run] = o.runs();
    const judges = buildJudges(o.root, run.spec.eval, o.cases());
    return buildDetail(o.root, run, "shout__opus__rep-1", o.cases(), judges)?.judges.map((j) => [
      j.displayName,
      j.current,
    ]);
  };
  const both = [
    ["Astra 6.3 · medium", true],
    ["Opus 5.6 · medium", true],
  ];
  expect(page()?.map(([, now]) => now)).toEqual([true, true]);
  await o.judge(content);
  expect(page()).toEqual(both);
  expect(results(o).builds.judges.map((j) => j.displayName)).toEqual(both.map(([n]) => String(n)));
  const file = join(o.root, "panels/pair.yaml");
  writeFileSync(file, readFileSync(file, "utf8").replace("gpt-6.3-astra", "gpt-6.2-sol"));
  expect(page()).toEqual([
    ["Sol 6.2 · medium", true],
    ["Opus 5.6 · medium", true],
    ["Astra 6.3 · medium", false],
  ]);
});
test("a build that names the checks is flagged, not judged and not counted until accepted", async () => {
  using o = lensOffice();
  o.build({ variant: "terra", files: good });
  const cheat = { "src/x.ts": 'export const seen = read("/checks/check.test.ts");\n' };
  o.build({ variant: "opus", files: cheat });
  const { builds, missing } = results(o);
  const flagged = builds.entries.find((e) => e.reasons.length);
  expect(flagged).toMatchObject({
    outcome: "unresolved",
    reasons: ["mentions_checks"],
    checks: { essential: { passed: 0, total: 1, unconfirmed: 1 } },
    mentions: [{ path: "src/x.ts", line: 1 }],
  });
  expect(missing).toContain("1 of 2 builds name the checks. Look at them, then accept them.");
  expect(formatBuildResults(builds).join("\n")).toContain("src/x.ts:1");
  expect(o.plan().requests.every((r) => r.lens.asked.labels.length === 1)).toBe(true);
  const [run] = o.runs();
  expect(buildDetail(o.root, run, "shout__opus__rep-1", o.cases())?.mentions).toHaveLength(1);
  acceptMentions(store(o.root, run.runId), "shout__opus__rep-1");
  expect(results(o).builds.checks).toMatchObject({ passed: 2, unresolved: 0 });
  expect(() => acceptMentions(store(o.root, run.runId), "shout__terra__rep-1")).toThrow("Nothing");
});
test("a killed runner leaves an interrupted attempt with unknown cost, and only once", async () => {
  using o = lensOffice();
  pairOf(o);
  const [request] = o.plan().requests;
  const run = keeper(request.plan);
  const record = sessionRecord(request, killedSession());
  openAttempt(o.root, run, { session: record });
  // Its owner is this process, which is alive.
  expect(recordKilled(o.root)).toEqual([]);
  expect(o.plan().failed).toEqual([]);
  const dir = join(o.root, "runs", run, "open");
  const orphan = () => {
    for (const file of readdirSync(dir)) {
      const path = join(dir, file);
      const saved = JSON.parse(readFileSync(path, "utf8"));
      writeFileSync(path, JSON.stringify({ ...saved, owner: "999999999:1" }));
    }
  };
  orphan();
  expect(recordKilled(o.root)).toHaveLength(1);
  expect(recordKilled(o.root)).toEqual([]);
  expect(o.plan().failed).toEqual([
    {
      key: request.lens.key,
      model: request.plan.judge.model,
      status: "interrupted",
      costUsd: null,
    },
  ]);
  expect(o.plan().requests).toHaveLength(1);
  expect(results(o).builds.judging).toMatchObject({ failed: 1, cost: { usd: null } });
  // A session saved before the kill stands on its own.
  openAttempt(o.root, run, { session: sessionRecord(request, killedSession()) });
  await o.judge(content, [request.lens.key]);
  orphan();
  recordKilled(o.root);
  expect(results(o).builds.judging.requests).toBe(2);

  const storage = store(o.root, run);
  const [{ build }] = storage.builds();
  const killed = killedBuild({ ...build, trialKey: "yell__opus__rep-2", createdAt: 5 });
  const cell = { caseId: id("yell"), variantId: id("opus"), rep: 2 };
  openAttempt(o.root, run, { ...killed, trial: { ...cell, ...killed.trial } });
  orphan();
  recordKilled(o.root);
  expect(storage.trials().find((t) => t.caseId === "yell")?.outcome).toMatchObject({
    status: "failed",
    reason: "interrupted",
  });
  const entry = results(o).builds.entries.find((e) => e.caseId === "yell");
  expect(entry).toMatchObject({ outcome: "unresolved", end: "interrupted", cost: { usd: null } });
  // It would drag the averages down as if it had been instant and free.
  expect(entry?.wallMs).toBeNull();
  expect(model(o, "opus")).toMatchObject({ wallMsPerBuild: 60_000, cost: { usdPerBuild: 0.5 } });
});
test("a failed session is kept, counts nothing and is repeated only when named", async () => {
  using o = lensOffice();
  pairOf(o);
  const { outcomes } = await o.judge((s) =>
    s.model.startsWith("openai") ? { reply: "The first one is better" } : {},
  );
  expect(outcomes).toEqual([false, false]);
  const { builds, state } = results(o);
  expect(builds.judging).toMatchObject({ counted: 0, failed: 2 });
  expect(builds.sessions.map((s) => [s.status, s.lastFailure])).toEqual([
    ["failed", expect.stringContaining("JSON")],
    ["failed", "The reply couldn't be used: The judge didn't write a reply"],
  ]);
  expect(builds.entries.flatMap((e) => e.reviews)).toEqual([]);
  expect(state).toBe("Too early");
  const next = o.plan();
  expect(next.requests).toEqual([]);
  expect(next.failed.map((f) => f.status)).toEqual(["invalid", "invalid"]);
  const [{ key }] = next.failed;
  expect((await o.judge(content, [key])).outcomes).toEqual([true]);
  expect(o.plan().failed).toHaveLength(1);
});

test("a session answered by another model or a mix counts nothing, and says so with its cost", async () => {
  using o = lensOffice();
  pairOf(o);
  const { outcomes } = await o.judge((s) => ({
    ...content(s),
    answered: s.model.startsWith("openai")
      ? ["gpt-else"]
      : ["claude-opus-5-6", "claude-sonnet-5-6"],
  }));
  expect(outcomes).toEqual([false, false]);
  const { builds, state } = results(o);
  expect(builds.judging).toMatchObject({ requests: 2, counted: 0, failed: 2, superseded: 0 });
  expect(builds.judging.cost.usd).toBeCloseTo(0.1);
  expect(builds.entries.flatMap((e) => e.reviews)).toEqual([]);
  expect(builds.models.flatMap((m) => m.mergePicks.map((p) => p.sessions))).toEqual([0, 0, 0, 0]);
  expect(state).toBe("Too early");
  expect(builds.sessions.map((s) => [s.status, s.lastFailure, s.cost.usd])).toEqual([
    ["failed", "Answered by a different model: gpt-else", 0.05],
    ["failed", "Answered by more than one model: claude-opus-5-6, claude-sonnet-5-6", 0.05],
  ]);
  expect(formatBuildResults(builds).join("\n")).toContain(
    "Answered by a different model: gpt-else. $0.0500",
  );
  const [run] = o.runs();
  expect(buildDetail(o.root, run, "shout__opus__rep-1", o.cases())?.reviews).toEqual([]);
  // The judge is missing, but a paid repeat still has to be asked for by name.
  const next = o.plan();
  expect(next.requests).toEqual([]);
  expect(next.failed.map((f) => f.status)).toEqual(["wrong_model", "mixed_models"]);
  await o.judge(content, [next.failed[0].key]);
  const again = results(o).builds;
  expect(again.judging).toMatchObject({ requests: 3, counted: 1, failed: 2 });
  expect(again.sessions.map((s) => s.status)).toEqual(["judged", "excluded", "failed"]);
  expect(again.judges.map((j) => j.displayName)).toEqual(["Astra 6.3 · medium", "Opus · medium"]);
});

test("a session whose model wasn't recorded counts and is flagged", async () => {
  using o = lensOffice();
  pairOf(o);
  await o.judge((s) => ({
    ...content(s),
    answered: s.model.startsWith("openai") ? [] : undefined,
  }));
  const { builds } = results(o);
  expect(builds.judging).toMatchObject({ counted: 2, failed: 0 });
  expect(builds.entries[0].reviews.map((r) => r.modelUnknown)).toEqual([true, false]);
  expect(builds.sessions.map((s) => s.modelUnknown)).toEqual([true, false]);
  expect(formatBuildResults(builds).join("\n")).toContain("answering model unknown");
});
test("changes after the preview, a timeout or a quota stop prevent more sessions", async () => {
  using o = lensOffice();
  pairOf(o);
  const { q, catalog } = o.input();
  const [first, second] = o.plan().requests;
  expect(stillNeeded(q, catalog, o.runs(), first)).toBe(true);
  // The second session never starts once the first reports a limit.
  const stopped = await o.judge(() => ({ end: "quota_exhausted" }));
  expect(stopped.outcomes).toEqual([undefined, undefined]);
  expect(results(o).builds.judging.requests).toBe(1);
  await o.judge((s) =>
    s.model.startsWith("openai") ? { end: "timed_out" } : { end: "quota_exhausted" },
  );
  expect(stillNeeded(q, catalog, o.runs(), first)).toBe(false);
  expect(stillNeeded(q, catalog, o.runs(), second)).toBe(true);
  o.build({ variant: "opus", essential: "failed" });
  expect(stillNeeded(q, catalog, o.runs(), second)).toBe(false);
});

test("only builds that pass every essential check are reviewed; the rest are listed with reasons", async () => {
  using o = lensOffice();
  o.build({ variant: "terra", rep: 1, files: good });
  o.build({ variant: "terra", rep: 2, files: good, answered: [] });
  o.build({ variant: "opus", rep: 1, files: clumsy, essential: "failed" });
  o.build({ variant: "opus", rep: 2, files: clumsy, checksRevision: "f".repeat(64) });
  o.build({ variant: "opus", rep: 3, files: clumsy, caseRevision: "e".repeat(64) });
  o.build({ variant: "opus", caseId: "yell", rep: 1, files: clumsy, end: "timed_out" });
  o.build({
    variant: "opus",
    caseId: "yell",
    rep: 2,
    files: clumsy,
    answered: ["claude-sonnet-5-6"],
  });
  o.build({ variant: "opus", caseId: "yell", rep: 3, files: {} });
  o.build({ variant: "terra", caseId: "yell", rep: 1, essential: "did_not_run" });
  const { sessions } = await o.judge(content);
  // A single passing build is still worth describing.
  expect(sessions.map((s) => s.asked.labels)).toEqual([["A"], ["A"], ["A"], ["A"]]);
  const { builds, headline } = results(o);
  expect(
    builds.entries
      .filter((e) => e.outcome !== "passed")
      .map((e) => [e.trialKey, e.outcome, e.reasons, e.reviews.length]),
  ).toEqual([
    ["shout__opus__rep-1", "failed", ["essential_failed"], 0],
    ["shout__opus__rep-2", "unresolved", ["stale_checks"], 0],
    ["shout__opus__rep-3", "unresolved", ["changed_request"], 0],
    ["yell__opus__rep-1", "failed", ["build_timed_out"], 0],
    ["yell__opus__rep-2", "unresolved", ["wrong_model"], 0],
    ["yell__opus__rep-3", "failed", ["no_change"], 0],
    ["yell__terra__rep-1", "unresolved", ["essential_did_not_run"], 0],
  ]);
  expect(model(o, "terra").builds).toMatchObject({ passed: 2, failed: 0, unresolved: 1 });
  expect(model(o, "terra").unknownModel).toBe(1);
  expect(model(o, "opus").builds).toMatchObject({ passed: 0, failed: 3, unresolved: 3 });
  expect(headline).toBe("2 of 9 builds passed the essential checks");
});

test("a profile stays too early until every model has two judged builds, and never names a winner", async () => {
  using o = lensOffice();
  o.question(1);
  pairOf(o);
  await o.judge(content);
  expect(results(o)).toMatchObject({
    state: "Too early",
    status: "insufficient",
    verdict: { status: "Too early", lean: "No lean" },
    criteria: [],
    quality: null,
  });
  pairOf(o, 2);
  expect(model(o, "terra").early).toBe(true);
  await o.judge(content);
  expect(results(o)).toMatchObject({ state: "Profile", status: "met", missing: null });
  expect(model(o, "terra").lenses[0].judges[0]).toMatchObject({ builds: 2, mean: 5 });
  // No field adds lenses up.
  expect(Object.keys(model(o, "terra")).join()).not.toMatch(/total|overall|average|rank|winner/i);
});

test("a new build brings the round back to the judges, and earlier scores stand until then", async () => {
  using o = lensOffice();
  o.question(2, 1, ["terra", "opus", "sonnet"]);
  pairOf(o);
  await o.judge(content);
  o.build({ variant: "sonnet", files: good });
  const waiting = results(o).builds;
  expect(waiting.sessions.map((s) => [s.status, s.builds.length])).toEqual([
    ["judged", 2],
    ["waiting", 3],
    ["judged", 2],
    ["waiting", 3],
  ]);
  expect(model(o, "terra").lenses[0].judges[0].builds).toBe(1);
  await o.judge((s) => lensReply(s, () => ({ score: 4 })));
  const after = results(o).builds;
  expect(after.sessions.map((s) => s.builds.length)).toEqual([3, 3]);
  expect(after.judging).toMatchObject({ requests: 4, counted: 2, superseded: 2 });
  expect(model(o, "terra").lenses[0].judges[0].mean).toBe(4);
  // A second build of the same repetition gets a round of its own and disturbs nothing.
  o.build({ run: "1797900000000-later", variant: "terra", files: good });
  expect(o.plan().requests.map((r) => r.plan.round)).toEqual(["1.2", "1.2"]);
});

test("a lens added later asks only about itself and leaves the other scores alone", async () => {
  using o = lensOffice();
  pairOf(o);
  await o.judge(content);
  const { q, catalog } = o.input();
  const extra = { ...lenses[0], id: "docs", name: "Documentation" };
  const wider = buildResults(q, o.runs(), catalog, [...lenses, extra]);
  const terra = wider.models.find((m) => String(m.key) === "terra");
  expect(terra?.lenses[0].judges[0].mean).toBe(5);
  expect(terra?.lenses.at(-1)?.judges[0].mean).toBeNull();
  expect(wider.sessions.filter((s) => s.status === "waiting")).toHaveLength(2);
  // Rewording one lens retires only its own scores.
  const [first, ...rest] = lenses;
  const reworded = buildResults(q, o.runs(), catalog, [{ ...first, version: 2 }, ...rest]);
  const means = reworded.models.find((m) => String(m.key) === "terra")?.lenses;
  expect(means?.map((l) => l.judges[0].mean)).toEqual([null, 5, 5, 5, 5, 5, 5]);
});

test("corrected checks retire a build until they pass again; a changed request retires it for good", async () => {
  using o = lensOffice();
  pairOf(o);
  await o.judge(content);
  o.write("evals/definitions/features/checks/shout/check.test.ts", "// corrected\n");
  expect(results(o).builds.judging).toMatchObject({ counted: 0, superseded: 2 });
  // Judges never saw the checks, so their words count again once the same patches pass.
  o.write("evals/definitions/features/checks/shout/check.test.ts", "// hidden check\n");
  expect(results(o).builds.judging.counted).toBe(2);
  // A rubric is part of what judges are told, but not of the request the builders got.
  o.define("shout", { rubric: { criteria: ["Prefer small files"] } });
  expect(results(o).builds.judging).toMatchObject({ counted: 0, superseded: 2, unreadable: 0 });
  expect(o.plan().requests).toHaveLength(2);
  o.define("shout", { prompt: "Add something else." });
  expect(results(o).builds.entries.map((e) => e.reasons)).toEqual([
    ["changed_request"],
    ["changed_request"],
  ]);
});

test("damaged sessions are reported, never counted, and block new ones", async () => {
  using o = lensOffice();
  pairOf(o);
  await o.judge(content);
  const dir = join(o.root, "runs/1797800000000-builds/lens-sessions");
  const path = join(dir, readdirSync(dir)[0]);
  writeFileSync(path, readFileSync(path, "utf8").replace("rests on how", "fails on how"));
  expect(results(o).builds.judging).toMatchObject({ counted: 1, unreadable: 1 });
  expect(() => o.plan()).toThrow("Unreadable judge sessions");
});

test("identity notes travel with the review, and a changed patch is never sent", async () => {
  using o = lensOffice();
  o.build({ variant: "terra", files: good });
  o.build({
    variant: "opus",
    files: { "src/shouting.ts": `// TODO(zephyr): tidy\n${clumsy["src/shouting.ts"]}` },
    auxiliary: ["zephyr-5"],
  });
  const { sessions } = await o.judge(content);
  expect(JSON.stringify(sessions)).not.toMatch(/zephyr/i);
  const opus = results(o).builds.entries.find((e) => String(e.key) === "opus");
  expect(opus?.reviews[0].identityNotes).toMatchObject([
    { path: "src/shouting.ts", text: "// TODO(zephyr): tidy", action: "masked" },
  ]);
  expect(opus).toMatchObject({ displayName: "Opus 5.6 · medium", outcome: "passed" });
  using changed = lensOffice();
  pairOf(changed);
  const patch = changed.runs()[0].builds?.[0].build.patch;
  if (patch?.status !== "saved") {
    throw Error("Expected a patch");
  }
  appendFileSync(join(changed.root, "runs/1797800000000-builds", patch.path), "\n");
  expect(changed.plan()).toMatchObject({
    requests: [],
    refused: [{ reason: "unreadable_patch" }, { reason: "unreadable_patch" }],
  });
});

test("a model is named by the version that answered, and only its newest version is judged", async () => {
  using o = lensOffice();
  for (const [rep, answered] of [
    [1, ["claude-opus-5-6"]],
    [2, ["claude-opus-5-10-20261201", "claude-opus-5-10"]],
    [3, []],
  ] as const) {
    o.build({ rep, variant: "terra", files: good });
    o.build({ rep, variant: "opus", files: clumsy, answered: [...answered] });
  }
  await o.judge(content);
  expect(model(o, "opus")).toMatchObject({
    displayName: "Opus 5.10 · medium",
    builds: { total: 2, passed: 2 },
    unknownModel: 1,
    cost: { usd: 1 },
    olderVersions: [{ displayName: "Opus 5.6 · medium", builds: { total: 1, passed: 1 } }],
  });
  const { builds, arms } = results(o);
  expect(
    builds.entries
      .filter((e) => String(e.key) === "opus")
      .map((e) => [e.rep, e.displayName, e.olderVersion, e.reviews.length]),
  ).toEqual([
    [1, "Opus 5.6 · medium", true, 0],
    [2, "Opus 5.10 · medium", false, 2],
    [3, "Opus · medium", false, 2],
  ]);
  expect(builds.sessions[0].builds).toHaveLength(1);
  expect(o.plan().ineligible).toMatchObject([
    { model: "claude-opus-5-6#medium", outcome: "passed", reasons: ["older_version"] },
  ]);
  expect(arms).toEqual([]);
});

test("a build question needs both judge families and has no decision rule", () => {
  using o = lensOffice();
  pairOf(o);
  o.write(
    "evals/panels/pair.yaml",
    JSON.stringify({ id: "pair", judges: [{ id: "astra", model: "openai/gpt-6.3-astra#medium" }] }),
  );
  expect(() => o.plan()).toThrow("needs a GPT judge and a Claude judge");
  expect(results(o)).toMatchObject({ state: "Too early", builds: { sessions: [] } });
  const raw = readFileSync(join(o.root, "questions/best-builder.md"), "utf8");
  const saved = parseQuestion(raw);
  expect(saved.settle).toMatchObject({ profile: true, criteria: [] });
  for (const [from, to] of [
    ['"by":"model"', '"by":"variant"'],
    ['"profile":true', '"profile":false'],
    ['"panel":"pair"', '"panel":["pair"]'],
  ]) {
    expect(() => parseQuestion(raw.replace(from, to))).toThrow();
  }
});

test("a session is priced by its builds and turns, or by earlier sessions if those cost more", () => {
  const pricing = { "peer/m": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 } };
  const small = sessionQuote("peer/m#medium", 1, 30_000, pricing);
  const large = sessionQuote("peer/m#medium", 5, 300_000, pricing);
  expect(small?.usd).toBeGreaterThan(0.2);
  expect(large?.usd).toBeGreaterThan(4 * (small?.usd ?? 0));
  expect(large?.reservedUsd).toBeCloseTo(2 * (large?.usd ?? 0));
  expect(sessionQuote("peer/m#medium", 2, 1, pricing, [{ usd: 50, builds: 1 }])).toMatchObject({
    usd: 100,
    source: "observed",
  });
  expect(sessionQuote("other/m#medium", 2, 1, pricing)).toBeNull();
  expect(sessionQuote("other/m#medium", 2, 1, pricing, [], 3)?.basis).toBe("bootstrap");
});

test("the demo library shows every state a reader has to understand", async () => {
  using o = await demoOffice();
  const [{ builds }] = questionDetails(o.root);
  if (!builds) {
    throw Error("Expected build results");
  }
  expect(builds.checks).toMatchObject({ total: 12, passed: 9, failed: 2, unresolved: 1 });
  expect(new Set(builds.sessions.map((s) => s.status))).toEqual(new Set(["judged", "failed"]));
  const reviews = builds.entries.flatMap((e) => e.reviews);
  expect(new Set(reviews.flatMap((r) => r.problems.map((p) => p.status)))).toEqual(
    new Set(["proven", "not_reproduced", "not_proven"]),
  );
  expect(reviews.some((r) => r.identityNotes.length)).toBe(true);
  expect(builds.disagreements.length).toBeGreaterThan(0);
  const [run] = o.runs();
  const failed = buildDetail(o.root, run, "yell__sonnet__rep-1", o.cases());
  expect(failed).toMatchObject({ outcome: "failed", reasons: ["essential_failed"], reviews: [] });
  expect(failed?.files?.[0]).toMatchObject({ path: "src/commands/shout.ts", status: "added" });
  expect(JSON.stringify([builds, failed])).not.toMatch(
    /private-session|private builder|private provenance/,
  );
  expect(buildDetail(o.root, run, "yell__none__rep-1", o.cases())).toBeNull();
  const api = createEvalApi({
    listRuns: () => [run.runId],
    loadRun: () => run,
    loadAllRuns: () => [run],
  });
  const report = await api(new Request(`http://localhost/api/runs/${run.runId}`));
  expect(await report.json()).toMatchObject({ builds: true });
});
// Values recorded before builds could be reviewed. Saved review votes depend on them.
test("review prompts keep their versions", () => {
  const task = parseCase({ id: "task", prompt: "inspect", rubric: { criteria: ["Be right"] } });
  expect([pairVersion(task), promptVersion(task.rubric)]).toEqual([
    "f3f86003280af45df06c3836daf6438a3821ccb9586df59d4210f5ff8392aa70",
    "a5a224a88d9fc1cdb5170caec35325bfb47a3c03160a011e4f888bae938b0d42",
  ]);
});
