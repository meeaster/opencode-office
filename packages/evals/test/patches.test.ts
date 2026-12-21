import { expect, test } from "bun:test";
import { appendFileSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildDetail, patchQuote, stillNeeded } from "../src/adapters/patches.ts";
import { questionDetails } from "../src/adapters/questions.ts";
import { formatBuildResults, withBuildResults } from "../src/core/build-results.ts";
import { promptVersion } from "../src/core/blind.ts";
import { pairKey, pairVersion } from "../src/core/pairs.ts";
import { parseCase } from "../src/core/parse.ts";
import { maskIdentity, parsePatch } from "../src/core/patch.ts";
import { patchPlan, patchVerdict } from "../src/core/patch-pairs.ts";
import { evaluateQuestion } from "../src/core/questions.ts";
import { clumsy, demoOffice, good, patchOffice, reply, shownPatch } from "./patches.fixture.ts";

type Office = ReturnType<typeof patchOffice>;
const goodPatch = /commands\/shout/;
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
const voteDir = (o: Office) => join(o.root, "runs/1797800000000-builds/patch-votes");

test("a patch is read by hunk size, so code that looks like a header stays content", () => {
  using o = patchOffice();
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

test("attribution is masked and reported; model names in product code stay and are reported", () => {
  const body = [
    "// Generated with Claude Code",
    "// TODO(opus): tidy up",
    "// As an AI assistant, I kept this simple.",
    " * Co-Authored-By: Someone <someone@example.invalid>",
    'const providers = ["openai", "anthropic"];',
    "// Rendered with the shared helper",
    "const opusculum = 1;",
  ];
  const patch = `diff --git a/a.ts b/a.ts\nnew file mode 100644\n--- /dev/null\n+++ b/a.ts\n@@ -0,0 +1,${body.length} @@\n${body.map((l) => "+" + l).join("\n")}\n`;
  const { text, leaks } = maskIdentity(patch, ["opus"]);
  expect(leaks.map((l) => l.action)).toEqual(["masked", "masked", "masked", "masked", "mention"]);
  expect(text).toContain("+// [attribution removed]\n+// [attribution removed]\n");
  expect(text).not.toMatch(/Claude|TODO|Someone|assistant/);
  for (const line of body.slice(4)) {
    expect(text).toContain("+" + line);
  }
  expect(parsePatch(text)[0].added).toBe(body.length);
});

test("judges see the request, source and two patches in both orders, and nothing about the builders", async () => {
  using o = patchOffice();
  pairOf(o);
  const orders = new Set<string>();
  for (let draw = 1; draw <= 8; draw++) {
    const { prompts, outcomes } = await o.judge((p) => reply(p, goodPatch), draw);
    expect(outcomes).toEqual([true, true]);
    for (const prompt of prompts) {
      orders.add(goodPatch.test(shownPatch(prompt, "A")) ? "good first" : "good second");
      expect(prompt).toContain("Add a shout command (shout)");
      expect(prompt).toContain("Keep command handlers in src/commands");
      expect(prompt).toContain("Other commands follow this shape");
      const [, data] = prompt.split("Every aspect that isn't a tie");
      expect(data).not.toMatch(
        /private|terra|opus|sonnet|claude|gpt|openai|1797800000000|rep-|essential|Prints upper case|Has help text|session|0\.5/i,
      );
    }
  }
  expect(orders.size).toBe(2);
  // Both orders resolve to the same build.
  const [matchup] = results(o).builds.matchups;
  expect(matchup.votes).toMatchObject({ arm: 16, against: 0, tie: 0 });
  const votes = matchup.pairs[0].votes;
  expect(new Set(votes.map((v) => v.labels.A)).size).toBe(2);
  expect(
    votes.every((v) => v.aspects[0].cites[0].side === "arm" && v.aspects[0].cites[0].verified),
  ).toBe(true);
  expect(votes[0].unverifiedBugClaims[0]).toMatchObject({ side: "against", quoteFound: true });
});

test("GPT and Claude judges are both collected, with same-family votes labelled", async () => {
  using o = patchOffice();
  pairOf(o);
  await o.judge((p, model) => reply(p, model.startsWith("openai") ? goodPatch : null));
  const read = () => results(o).builds.matchups[0];
  expect(
    read().pairs[0].votes.map((v) => [v.judge.family, v.sameFamily, v.preferred, v.counted]),
  ).toEqual([
    ["openai", "arm", "arm", true],
    ["anthropic", "against", "none", true],
  ]);
  expect(read().votes).toMatchObject({ arm: 1, against: 0, tie: 1 });
  expect(read().unrelatedVotes.total).toBe(0);
  o.question(2, 1, ["terra", "opus"], "cross-family");
  // Still asked and shown, but this question doesn't count relatives.
  expect(read().pairs[0].votes.map((v) => v.counted)).toEqual([false, false]);
  expect(read().votes.total).toBe(0);
  o.write(
    "evals/panels/pair.yaml",
    JSON.stringify({ id: "pair", judges: [{ id: "astra", model: "openai/gpt-6.3-astra#medium" }] }),
  );
  expect(() => o.plan()).toThrow("needs a GPT judge and a Claude judge");
});

test("a reply must name a winner per aspect and quote a patch it was shown", () => {
  const quotes = (c: { quote: string }) => c.quote === "real";
  const tie = { winner: "tie", reason: "Same.", cites: [] };
  const won = { winner: "A", reason: "Better.", cites: [{ in: "A", path: "a.ts", quote: "real" }] };
  const base = {
    winner: "A",
    reason: "A is simpler.",
    aspects: { fit: won, readability: tie, reuse: tie, scope: tie },
    suspectedBugs: [],
  };
  expect(patchVerdict(base, quotes).preference).toBe("A");
  expect(patchVerdict({ ...base, winner: "tie" }, quotes).preference).toBe("none");
  const bug = { patch: "B", path: "b.ts", quote: "guess", claim: "May crash." };
  expect(patchVerdict({ ...base, suspectedBugs: [bug] }, quotes).suspectedBugs[0].verified).toBe(
    false,
  );
  for (const bad of [
    { winner: "C" },
    { reason: " " },
    { score: 9 },
    { aspects: { ...base.aspects, fit: { ...won, cites: [] } } },
    { aspects: { ...base.aspects, fit: tie } },
    {
      aspects: {
        ...base.aspects,
        fit: { ...won, cites: [{ ...won.cites[0], quote: "invented" }] },
      },
    },
    { aspects: { ...base.aspects, fit: { ...won, cites: [{ ...won.cites[0], in: "source" }] } } },
    { aspects: { fit: won, readability: tie, reuse: tie } },
    { suspectedBugs: undefined },
  ]) {
    expect(() => patchVerdict({ ...base, ...bad }, quotes)).toThrow();
  }
});

test("an unusable answer is kept as a failure and isn't requested again unless named", async () => {
  using o = patchOffice();
  pairOf(o);
  const { outcomes } = await o.judge((p, model) =>
    model.startsWith("openai") ? "A is better" : { output: reply(p, goodPatch), toolCalls: 1 },
  );
  expect(outcomes).toEqual([false, false]);
  const next = o.plan();
  expect(next.requests).toEqual([]);
  expect(next.failed.map((f) => f.status)).toEqual(["invalid", "invalid"]);
  expect(results(o).builds.judging).toMatchObject({ counted: 0, failed: 2 });
  expect(results(o).builds.matchups[0].pairs[0].status).toBe("waiting");
  const [{ key }] = next.failed;
  expect((await o.judge((p) => reply(p, goodPatch), 1, [key])).outcomes).toEqual([true]);
  expect(o.plan().failed).toHaveLength(1);
});

test("work changes after the preview, or a quota stop, prevent dispatch", async () => {
  using o = patchOffice();
  pairOf(o);
  const { q, catalog } = o.input();
  const [first, second] = o.plan().requests;
  expect(stillNeeded(q, catalog, o.runs(), first)).toBe(true);
  const { outcomes } = await o.judge(() => ({ quota: true }));
  // The second request is never sent once the first reports a limit.
  expect(outcomes).toEqual([undefined, undefined]);
  expect(results(o).builds.judging.requests).toBe(1);
  await o.judge((_, model) => (model.startsWith("openai") ? { fail: true } : { quota: true }));
  expect(stillNeeded(q, catalog, o.runs(), first)).toBe(false);
  expect(stillNeeded(q, catalog, o.runs(), second)).toBe(true);
  o.build({ variant: "opus", essential: "failed" });
  expect(stillNeeded(q, catalog, o.runs(), second)).toBe(false);
});

test("only builds that pass every essential check are compared; the rest are listed with reasons", async () => {
  using o = patchOffice();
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
  expect(o.plan().requests).toEqual([]);
  const { builds, state, headline } = results(o);
  expect(
    builds.entries
      .filter((e) => e.outcome !== "passed")
      .map((e) => [e.trialKey, e.outcome, e.reasons]),
  ).toEqual([
    ["shout__opus__rep-1", "failed", ["essential_failed"]],
    ["shout__opus__rep-2", "unresolved", ["stale_checks"]],
    ["shout__opus__rep-3", "unresolved", ["changed_request"]],
    ["yell__opus__rep-1", "failed", ["build_timed_out"]],
    ["yell__opus__rep-2", "unresolved", ["wrong_model"]],
    ["yell__opus__rep-3", "failed", ["no_change"]],
    ["yell__terra__rep-1", "unresolved", ["essential_did_not_run"]],
  ]);
  expect(
    builds.models.map((m) => [
      String(m.key),
      m.builds.passed,
      m.builds.failed,
      m.builds.unresolved,
      m.unknownModel,
    ]),
  ).toEqual([
    ["terra", 2, 0, 1, 1],
    ["opus", 0, 3, 3, 0],
  ]);
  expect(builds.matchups[0]).toMatchObject({ votes: { total: 0 }, winner: null, pairs: [] });
  expect(headline).toBe("2 of 9 builds passed the essential checks");
  expect(state).toBe("Too early · no lean");
});

test("a changed request retires builds; corrected checks wait for a rerun", async () => {
  using o = patchOffice();
  pairOf(o);
  await o.judge((p) => reply(p, goodPatch));
  expect(results(o).builds.judging.counted).toBe(2);
  o.write("evals/definitions/features/checks/shout/check.test.ts", "// corrected\n");
  expect(results(o).builds.entries.map((e) => e.reasons)).toEqual([
    ["stale_checks"],
    ["stale_checks"],
  ]);
  expect(results(o).builds.judging).toMatchObject({ counted: 0, superseded: 2 });
  // Judges never saw the checks, so their votes count again once the same patches pass.
  o.write("evals/definitions/features/checks/shout/check.test.ts", "// hidden check\n");
  expect(results(o).builds.judging.counted).toBe(2);
  o.define("shout", { prompt: "Add something else." });
  expect(results(o).builds.entries.map((e) => e.reasons)).toEqual([
    ["changed_request"],
    ["changed_request"],
  ]);
});

test("votes can't win for a model that passes the checks less often", async () => {
  using o = patchOffice();
  for (const rep of [1, 2, 3]) {
    o.build({ variant: "terra", rep, files: good, essential: rep === 3 ? "failed" : "passed" });
    o.build({ variant: "opus", rep, files: clumsy });
  }
  await o.judge((p) => reply(p, goodPatch));
  const detail = results(o);
  expect(detail.builds.matchups[0]).toMatchObject({
    votes: { arm: 4, against: 0 },
    winner: null,
    preferenceBlockedByChecks: "terra",
    state: "No clear winner",
  });
  expect(detail).toMatchObject({ state: "No clear winner", status: "not_met" });
  // The Claude vote names the version that judged.
  const voters = detail.builds.matchups[0].pairs.flatMap((r) => r.votes);
  expect(new Set(voters.map((v) => v.judge.displayName))).toContain("Opus 5.6 · medium");
  o.build({ variant: "terra", rep: 3, files: good });
  await o.judge((p) => reply(p, goodPatch));
  expect(results(o)).toMatchObject({ state: "Terra 6.1 · medium", status: "met" });
});

test("one build per model is too early whatever the question asks for", async () => {
  using o = patchOffice();
  o.question(1);
  pairOf(o);
  await o.judge((p) => reply(p, goodPatch));
  expect(results(o)).toMatchObject({
    state: "Too early · leaning Terra 6.1 · medium",
    status: "insufficient",
    verdict: { status: "Too early" },
    confidence: { value: 50 },
  });
  pairOf(o, 2);
  await o.judge((p) => reply(p, null));
  // Ties are votes, not missing evidence.
  expect(results(o)).toMatchObject({
    state: "No clear winner",
    builds: { matchups: [{ votes: { arm: 2, against: 0, tie: 2 } }] },
  });
});

test("packets that can't be shown fairly are refused whole and explained", () => {
  for (const [files, reason] of [
    [{ "src/big.ts": "// " + "long ".repeat(45_000) + "\n" }, "patch_too_large"],
    [{ "src/logo.png": "\0\u0001binary" }, "binary_change"],
    [{ "docs/claude-notes.md": "Notes\n" }, "identity_in_path"],
  ] as const) {
    using o = patchOffice();
    o.build({ variant: "terra", files: good });
    o.build({ variant: "opus", files });
    const { requests, refused } = o.plan();
    expect(requests).toEqual([]);
    expect(refused.map((r) => r.reason)).toEqual([reason]);
    const [detail] = questionDetails(o.root);
    expect(detail.builds?.matchups[0].pairs[0]).toMatchObject({
      status: "refused",
      refused: { reason },
    });
  }
});

test("identity notes travel with the vote", async () => {
  using o = patchOffice();
  o.build({ variant: "terra", files: good });
  o.build({
    variant: "opus",
    files: { "src/shouting.ts": `// Written by Claude\n${clumsy["src/shouting.ts"]}` },
  });
  const { prompts } = await o.judge((p) => reply(p, goodPatch));
  expect(prompts.join()).not.toContain("Written by Claude");
  expect(results(o).builds.matchups[0].pairs[0].votes[0].identityNotes).toEqual([
    {
      side: "against",
      path: "src/shouting.ts",
      line: 7,
      text: "// Written by Claude",
      action: "masked",
    },
  ]);
});

test("votes from an earlier prompt stay readable; damaged files are reported and never counted", async () => {
  using o = patchOffice();
  pairOf(o);
  await o.judge((p) => reply(p, goodPatch));
  // A rubric is part of the prompt but not of the request the builders got.
  o.define("shout", { rubric: { criteria: ["Prefer small files"] } });
  expect(results(o).builds.judging).toMatchObject({ counted: 0, superseded: 2, unreadable: 0 });
  expect(o.plan().requests).toHaveLength(2);
  o.define("shout");
  expect(results(o).builds.judging.counted).toBe(2);
  const [first, second] = readdirSync(voteDir(o));
  const path = join(voteDir(o), first);
  writeFileSync(
    path,
    readFileSync(path, "utf8").replace("follows the command", "breaks the command"),
  );
  expect(results(o).builds.judging).toMatchObject({ counted: 1, unreadable: 1 });
  expect(() => o.plan()).toThrow("Unreadable patch votes");
  const { promptSha256 }: { promptSha256: string } = JSON.parse(
    readFileSync(join(voteDir(o), second), "utf8"),
  );
  const packet = join(voteDir(o), "../patch-packets", promptSha256 + ".txt");
  appendFileSync(packet, "edited");
  expect(results(o).builds.judging).toMatchObject({ counted: 0, unreadable: 2 });
  renameSync(packet, packet + ".gone");
  expect(results(o).builds.judging.unreadable).toBe(2);
});

test("a packet is priced by its size, and a changed saved patch is never sent", () => {
  const pricing = { "peer/m": { input: 3, output: 15 } };
  expect(patchQuote("peer/m#medium", 300_000, pricing, [])).toMatchObject({
    usd: 0.3 + 0.18,
    reservedUsd: 0.96,
    basis: "patch-packet",
  });
  expect(
    patchQuote("peer/m#medium", 300_000, pricing, [{ usd: 1, characters: 150_000 }])?.usd,
  ).toBe(2);
  expect(patchQuote("other/m#medium", 300_000, pricing, [])).toBeNull();
  using o = patchOffice();
  pairOf(o);
  const patch = o.runs()[0].builds?.[0].build.patch;
  if (patch?.status !== "saved") {
    throw Error("Expected a patch");
  }
  appendFileSync(join(o.root, "runs/1797800000000-builds", patch.path), "\n");
  expect(o.plan()).toMatchObject({ requests: [], refused: [{ reason: "unreadable_patch" }] });
});

test("the demo library shows every state a reader has to understand", async () => {
  using o = await demoOffice();
  const [detail] = questionDetails(o.root);
  const { builds } = detail;
  if (!builds) {
    throw Error("Expected build results");
  }
  expect(builds.checks).toMatchObject({ total: 12, passed: 9, failed: 2, unresolved: 1 });
  expect(new Set(builds.matchups.flatMap((m) => m.pairs.map((p) => p.status)))).toEqual(
    new Set(["judged", "refused"]),
  );
  expect(formatBuildResults(builds).join("\n")).toContain("(same family)");
  expect(builds.models.map((m) => m.displayName)).toEqual([
    "Terra 6.1 · medium",
    "Opus 5.6 · medium",
    "Sonnet 5.6 · medium",
  ]);
  expect(builds.models[1].olderVersions).toMatchObject([{ displayName: "Opus 5.5 · medium" }]);
  const [run] = o.runs();
  const failed = buildDetail(o.root, run, "yell__sonnet__rep-1", o.cases());
  expect(failed).toMatchObject({
    outcome: "failed",
    reasons: ["essential_failed"],
    model: { status: "match" },
  });
  expect(failed?.files?.[0]).toMatchObject({ path: "src/commands/shout.ts", status: "added" });
  expect(JSON.stringify([builds, failed])).not.toMatch(
    /private-session|private builder|private provenance/,
  );
  expect(buildDetail(o.root, run, "yell__none__rep-1", o.cases())).toBeNull();
});

test("a model is named by the version that answered, and only its newest version counts", async () => {
  using o = patchOffice();
  for (const [rep, answered] of [
    [1, ["claude-opus-5-6"]],
    [2, ["claude-opus-5-10-20261201", "claude-opus-5-10"]],
    [3, []],
  ] as const) {
    o.build({ rep, variant: "terra", files: good });
    o.build({ rep, variant: "opus", files: clumsy, answered: [...answered] });
  }
  await o.judge((p) => reply(p, goodPatch));
  const { builds, arms, state } = results(o);
  expect(builds.models[1]).toMatchObject({
    displayName: "Opus 5.10 · medium",
    builds: { total: 2, passed: 2 },
    unknownModel: 1,
    cost: { usd: 1 },
    olderVersions: [{ displayName: "Opus 5.6 · medium", builds: { total: 1, passed: 1 } }],
  });
  expect(builds.checks.total).toBe(5);
  expect(
    builds.entries
      .filter((e) => e.key === "opus")
      .map((e) => [e.rep, e.displayName, e.olderVersion]),
  ).toEqual([
    [1, "Opus 5.6 · medium", true],
    [2, "Opus 5.10 · medium", false],
    [3, "Opus · medium", false],
  ]);
  const judged = builds.matchups[0].pairs.map((p) => p.against);
  expect(judged).toHaveLength(2);
  expect(judged.join()).not.toContain("shout__opus__rep-1");
  expect(o.plan().ineligible).toMatchObject([
    { model: "claude-opus-5-6#medium", outcome: "passed", reasons: ["older_version"] },
  ]);
  expect(formatBuildResults(builds).join("\n")).toContain("not counted: Opus 5.6 · medium");
  expect(arms).toEqual([]);
  expect(state).toBe("Terra 6.1 · medium");
  // When the alias moves on, earlier votes stop counting for it and stay on record.
  o.build({ rep: 1, caseId: "yell", variant: "opus", answered: ["claude-opus-6"] });
  const moved = results(o).builds;
  expect(moved.models[1]).toMatchObject({
    displayName: "Opus 6 · medium",
    olderVersions: [{ displayName: "Opus 5.10 · medium" }, { displayName: "Opus 5.6 · medium" }],
  });
  // The unknown build remains comparable, so only its pair still counts.
  expect(moved.judging).toMatchObject({ requests: 4, counted: 2, superseded: 2 });
});

test("a side request never renames or disqualifies a build, but its model is recognized in the patch", async () => {
  using o = patchOffice();
  o.build({ variant: "terra", files: good });
  o.build({
    variant: "opus",
    files: { "src/shouting.ts": `// TODO(zephyr): tidy\n${clumsy["src/shouting.ts"]}` },
    auxiliary: ["zephyr-5"],
  });
  const { prompts } = await o.judge((p) => reply(p, goodPatch));
  expect(prompts.join()).not.toMatch(/zephyr/i);
  const [terra, opus] = results(o).builds.entries.toSorted((a) => (a.key === "terra" ? -1 : 1));
  expect(opus).toMatchObject({
    displayName: "Opus 5.6 · medium",
    outcome: "passed",
    model: { status: "match", auxiliary: [{ model: "zephyr-5" }] },
  });
  expect(terra.model.auxiliary).toBeNull();
});

test("required judges see opposite orders that alternate across cases, repetitions and matchups", async () => {
  using o = patchOffice();
  const variants = ["terra", "opus", "sonnet"];
  o.question(2, 2, variants);
  const add = (rep: number) => {
    for (const caseId of ["shout", "yell"]) {
      for (const variant of variants) {
        o.build({ caseId, rep, variant, files: variant === "opus" ? clumsy : good });
      }
    }
  };
  const orders = () =>
    o.plan().requests.map(({ plan, c, patches: { pair } }) => ({
      pair: [pair.left.key, pair.right.key].join(),
      slot: `${c.id} ${pair.left.trial.rep}`,
      judge: String(plan.judge.id),
      first: plan.unblind.A.split("__")[1],
      key: pairKey(plan),
    }));
  add(1);
  add(2);
  const planned = orders();
  expect(planned).toHaveLength(24);
  expect(orders()).toEqual(planned);
  for (const rows of Map.groupBy(planned, (r) => r.pair + r.slot).values()) {
    expect(new Set(rows.map((r) => r.first)).size).toBe(2);
  }
  const astra = planned.filter((r) => r.judge === "astra");
  for (const rows of Map.groupBy(astra, (r) => r.pair).values()) {
    const first = Object.fromEntries(rows.map((r) => [r.slot, r.first]));
    expect(first["shout 1"]).not.toBe(first["shout 2"]);
    expect(first["shout 1"]).not.toBe(first["yell 1"]);
    expect(first["shout 1"]).toBe(first["yell 2"]);
  }
  // Even a single repetition of one case puts each builder first once per judge.
  const once = astra.filter((r) => r.slot === "shout 1").map((r) => r.first);
  expect(once.sort()).toEqual(["opus", "sonnet", "terra"]);

  // One judge fails first: a repeat keeps its order, and the other judge still sees the opposite.
  await o.judge((p, model) => (model.startsWith("openai") ? "no" : reply(p, null)));
  // The key covers the order, so equal keys mean equal orders.
  const failed = o.plan().failed.map((f) => f.key);
  expect(failed.sort()).toEqual(astra.map((r) => r.key).sort());
  // Builds arriving before the judged ones shift positions without unsettling saved votes.
  o.build({ run: "1797700000000-early", variant: "terra", files: good });
  o.build({ run: "1797700000000-early", variant: "opus", files: clumsy });
  expect(results(o).builds.judging).toMatchObject({ counted: 12, superseded: 0 });
  // The second draw reverses the first.
  const again = o.plan(2).requests.filter((r) => r.c.id === "yell" && r.plan.judge.id === "astra");
  expect(again).toHaveLength(6);
  for (const r of again) {
    const key = [r.patches.pair.left.key, r.patches.pair.right.key].join();
    const before = astra.find(
      (a) => a.pair === key && a.slot === `yell ${r.patches.pair.left.trial.rep}`,
    );
    expect(r.plan.unblind.A.split("__")[1]).not.toBe(before?.first);
  }
});

test("patch order is part of the plan and the packet", () => {
  using o = patchOffice();
  pairOf(o);
  const [{ plan, patches }] = o.plan().requests;
  const flip = patchPlan(patches.pair, plan.judge, plan.panel, plan.draw, plan.unblind.B);
  expect(flip.unblind).toEqual({ A: plan.unblind.B, B: plan.unblind.A });
  expect(flip.packetDigest).not.toBe(plan.packetDigest);
  expect(pairKey(flip)).not.toBe(pairKey(plan));
  expect(() => patchPlan(patches.pair, plan.judge, plan.panel, 1, "other")).toThrow();
});

// Values recorded before patches could be compared. Saved review votes depend on them.
test("review prompts keep their versions", () => {
  const task = parseCase({ id: "task", prompt: "inspect", rubric: { criteria: ["Be right"] } });
  expect([pairVersion(task), promptVersion(task.rubric)]).toEqual([
    "f3f86003280af45df06c3836daf6438a3821ccb9586df59d4210f5ff8392aa70",
    "a5a224a88d9fc1cdb5170caec35325bfb47a3c03160a011e4f888bae938b0d42",
  ]);
});
