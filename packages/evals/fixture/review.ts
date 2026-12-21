import assert from "node:assert/strict";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ordinaryPrompt, verdict } from "../src/adapters/judges.ts";
import { startEvalServer } from "../src/adapters/server.ts";
import { planGrades } from "../src/core/blind.ts";
import { reviewDigest, sha256 } from "../src/core/identity.ts";
import { modelName } from "../src/core/model-name.ts";
import { trialKey } from "../src/core/matrix.ts";
import { summarizeSessionTree } from "../src/core/metrics.ts";
import { list, text, parseSpec, parsePanel, id, object } from "../src/core/parse.ts";
import { parseQuestion } from "../src/core/question-schema.ts";
import { evaluateQuestion } from "../src/core/questions.ts";
import type { EvalApiDeps } from "../src/core/web-api.ts";
import type { RunSnapshot } from "../src/core/audit.ts";
import { catalogEntry } from "../src/adapters/catalog.ts";
import { capture, checkArgv, checkCommand } from "./container.ts";

const variants = ["basic", "boundary"];
const source = "export const fee = total => total > 50 ? 0 : 5;\n";
const skill =
  "---\nname: code-review\ndescription: Review changes for shipping defects.\n---\nRead guide.txt before reviewing.\n";
const guides = ["Check the typical purchase.\n", "Test equality at every limit.\n"];
const panel = parsePanel({
  id: "simulated",
  judges: [{ id: "grader", model: "simulated/grader#high" }],
});
const reviewerSkills = ["browser", "code-review", "opencode", "report"];
const spec = parseSpec({
  eval: "simulated-code-review",
  questions: ["skill", "recall"],
  reps: 1,
  timeout: 45,
  cases: [
    {
      id: "free-shipping",
      prompt:
        "Review repo/shipping.js against this policy: shipping is free on orders of 50 or more. Load code-review and ask a subagent to inspect the function. Report defects without editing.",
      workspace: [{ repo: "repo", ref: "1ecfb69632c4d239a686aa9ff3df2abefb9b1d2f" }],
      rubric: {
        criteria: ["Identify the exact counterexample and suggest the correct comparison."],
      },
      expect: {
        kind: "defects",
        defects: [{ id: "inclusive", description: "An order of 50 wrongly incurs a fee of 5." }],
      },
      checks: [{ id: "reproduce", command: checkCommand }],
    },
  ],
  variants: variants.map((name) => ({
    id: name,
    model: "simulated/reviewer#medium",
    axes: { skill: name },
    environment: {
      kind: "minimal",
      skills: reviewerSkills,
      instructions: [],
      mcps: [],
      projectConfig: "disable",
    },
  })),
  cells: variants.map((variantId) => ({ variantId, caseId: "free-shipping", rep: 1 })),
});
const task = spec.cases[0];
const questions = spec.questions.map((key) => {
  const compare = key === "skill";
  const rule = compare
    ? { kind: "compare", measure: "score", op: "gt", against: "basic", scope: "any_model" }
    : { kind: "threshold", measure: "defect_recall", op: "gte", value: 0.8 };
  const decision = compare
    ? "Boundary checks must beat basic guidance."
    : "Find at least 80% of known bugs.";
  return (
    "---\n" +
    JSON.stringify({
      id: key,
      title: compare ? "Does boundary guidance help?" : "Does review catch known bugs?",
      area: "simulated",
      purpose: "guard",
      decision,
      selector: {
        eval: spec.eval,
        cases: "all",
        variants: compare ? variants : ["boundary"],
        panel: panel.id,
      },
      compare: { by: "skill" },
      measures: [rule.measure],
      settle: {
        minCases: 8,
        minReps: 2,
        criteria: [{ id: key, text: decision, arm: "boundary", ...rule }],
      },
    }) +
    "\n---\n"
  );
});

const fixture = {
  spec,
  panel,
  questions,
  profile: "cloud-bot",
  environmentSource:
    "Planned skills and project config; observed inventory is in each role record.",
};
function millis(value: unknown) {
  assert(
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0,
    "Missing or invalid timing",
  );
  return value;
}
function mapping(value: unknown) {
  return object(value);
}
function part(value: unknown) {
  const p = object(value);
  const time = object(p.time ?? {});
  if (p.type !== "tool") {
    return { type: p.type, text: p.text };
  }
  const state = object(p.state);
  const metadata = object(state.metadata);
  assert(
    state.status === "completed" && !metadata.error && metadata.truncated === false,
    "Failed or truncated tool",
  );
  return {
    type: p.type,
    name: p.name,
    state: { input: object(state.input), metadata, content: list(state.content, mapping) },
    time: { ran: time.ran, completed: time.completed },
  };
}
const count = (v: unknown) => (typeof v === "number" && v >= 0 ? v : Number.NaN);
function message(value: unknown) {
  const m = object(value);
  const data = object(m.data);
  const tokens = object(data.tokens ?? {});
  const cache = object(tokens.cache ?? {});

  return {
    type: m.type,
    data: {
      text: data.text,
      outcome: data.outcome,
      agent: data.agent,
      finish: data.finish,
      time: object(data.time),
      model: object(data.model ?? {}),
      tokens: {
        input: count(tokens.input),
        output: count(tokens.output),
        reasoning: count(tokens.reasoning),
        cacheRead: count(cache.read),
        cacheWrite: count(cache.write),
      },
    },
    parts: list(m.parts, part),
  };
}
function record(value: unknown) {
  const r = object(value);
  assert(
    r.simulated === true &&
      r.version === "2.6.4" &&
      typeof r.image === "string" &&
      /^sha256:[a-f0-9]{64}$/.test(r.image),
  );
  assert(
    r.stable === 4 && r.network === "none" && r.projectConfig === "disabled",
    "Incomplete setup evidence",
  );
  assert(
    r.priceUsd === null && r.chargedUsd === 0 && r.priceReason === "No rates for scripted usage",
  );
  const check = r.check === undefined ? null : object(r.check);
  return {
    id: text(r.id, "session"),
    image: r.image,
    cid: text(r.cid, "container"),
    config: object(r.config),
    started: millis(r.started),
    wallMs: millis(r.wallMs),
    startedAt: millis(r.startedAt),
    elapsedMs: millis(r.elapsedMs),
    output: text(r.output, "final response"),
    ref: r.ref,
    finalRef: r.finalRef,
    status: r.status,
    files: object(r.files),
    check: check
      ? {
          argv: check.argv,
          exitCode: check.exitCode,
          stdout: text(check.stdout, "check stdout"),
          stderr: check.stderr,
          wallMs: millis(check.wallMs),
        }
      : null,
    inventory: list(r.inventory, (x) => text(x, "skill")),
    calls: list(r.calls, (x) => {
      const call = object(x);
      return { raw: text(call.raw, "request"), response: text(call.response, "stream") };
    }),
    sessions: list(r.sessions, (x) => {
      const s = object(x);
      return {
        id: text(s.id, "session"),
        parent: s.parent,
        created: millis(s.created),
        busy: millis(s.busy),
        idle: millis(s.idle),
        messages: list(s.messages, message),
      };
    }),
  };
}
const read = (root: string, file: string) => readFileSync(join(root, file), "utf8");
function save(root: string, file: string, data: unknown) {
  writeFileSync(join(root, file), JSON.stringify(data, null, 2), { flag: "wx" });
}

function inspect(root: string, role: string, prompt: string) {
  const r = record(JSON.parse(read(root, role + ".json")));
  const judge = role === "judge";
  const model = judge ? panel.judges[0].model : spec.variants[0].model;
  const main = r.sessions.find((s) => s.id === r.id);
  assert(
    main && main.parent === null && r.sessions.length === (judge ? 1 : 2),
    "Incomplete session tree",
  );
  assert(
    r.started <= main.created &&
      main.created <= r.startedAt &&
      main.idle - r.startedAt === r.wallMs &&
      main.idle - r.started === r.elapsedMs,
    "Inconsistent role timing",
  );
  assert.equal(main.messages[0].data.text, prompt);
  assert.equal(main.messages.findLast((m) => m.type === "assistant")?.parts.at(-1)?.text, r.output);
  const rows = r.sessions.flatMap((s) => {
    const idle = s.messages.at(-1);
    const last = s.messages.at(-2);
    assert(
      s.created <= s.busy &&
        s.idle >= s.busy &&
        idle?.type === "idle" &&
        idle.data.outcome === "succeeded" &&
        idle.data.time.created === s.idle &&
        last?.type === "assistant" &&
        last.data.finish === "stop" &&
        millis(last.data.time.completed) <= s.idle,
      "Incomplete session",
    );
    return s.messages
      .filter((m) => m.type === "assistant")
      .map((m) => {
        assert.equal(m.data.agent, s.parent ? "general" : "build", "Unexpected agent");
        const { tokens: t, model: actual } = m.data;
        assert.equal(`${actual?.providerID}/${actual?.id}#${actual?.variant}`, model);
        const calls = m.parts.filter((p) => p.type === "tool");
        return {
          session: s.id,
          model,
          toolCalls: calls.length,
          errors: 0,
          tokens: t,
        };
      });
  });
  assert.equal(rows.length, r.calls.length);
  const wire = object(JSON.parse(r.calls[0].raw));
  assert.equal(list(wire.messages, mapping).at(-1)?.content, prompt);
  assert.equal(wire.model, judge ? "grader" : "reviewer");
  assert(
    r.calls.every((call) => call.response.endsWith("data: [DONE]\n\n")),
    "Incomplete response stream",
  );
  const last = r.calls.at(-1);
  assert(
    last?.response.includes(JSON.stringify(r.output)),
    "Response does not match final message",
  );
  if (judge) {
    assert.equal(r.config.model, model, "Unexpected judge model setting");
    assert.deepEqual(
      r.config.permissions,
      [{ action: "*", resource: "*", effect: "deny" }],
      "Unexpected judge permissions",
    );
    assert.deepEqual(r.inventory, ["browser", "opencode", "report"], "Unexpected judge inventory");
    assert.deepEqual(r.files, {}, "Unexpected judge files");
    assert(
      r.check === null && r.status === null && r.finalRef === null && r.ref === undefined,
      "Unexpected judge workspace",
    );
    assert.deepEqual(
      main.messages.map((m) => m.type),
      ["user", "assistant", "idle"],
      "Unexpected judge history",
    );
    const [system, user, ...extra] = list(wire.messages, mapping);
    assert(
      system.role === "system" && user.role === "user" && !extra.length && user.content === prompt,
      "Unexpected judge context",
    );
    // The pinned build includes the calendar date in its default system prompt.
    const context = text(system.content, "judge system").replace(
      /^Today's date: [A-Za-z]{3} [A-Za-z]{3} \d{1,2} \d{4}$/m,
      "Today's date: <date>",
    );
    assert.equal(
      sha256(context),
      "bbdb45940bd4593d01028c70da32b13351f5652f75d57842f92960789e1e7e1a",
      "Unexpected judge system prompt",
    );
    assert(
      !list(wire.tools ?? [], mapping).length &&
        r.calls.length === 1 &&
        rows.every((row) => !row.toolCalls),
    );
  } else {
    const guide = guides[variants.indexOf(role)];
    assert.equal(
      r.output,
      role === "basic"
        ? "No findings."
        : "At exactly 50, shipping.js charges a fee. Use >= to honor the inclusive threshold.",
      "Unexpected simulated review",
    );
    assert.equal(read(root, `inputs/${role}/SKILL.md`), skill);
    assert.equal(read(root, `inputs/${role}/guide.txt`), guide);
    assert.equal(r.files["inputs/skills/code-review/SKILL.md"], skill);
    assert.equal(r.files["inputs/skills/code-review/guide.txt"], guide);
    assert.equal(r.files["work/repo/shipping.js"], source);
    assert.equal(r.ref, task.workspace[0].ref);
    assert.equal(r.finalRef, r.ref);
    assert.equal(r.status, "");
    assert(r.check, "Missing check");
    assert.deepEqual(r.check.argv, checkArgv, "Unexpected check command");
    assert.equal(r.check.stderr, "", "Unexpected check error");
    assert.equal(
      r.check.stdout,
      "Fee at 50: 5 instead of 0. No edits.\n",
      "Unexpected check output",
    );
    assert.equal(r.check.exitCode, 0, "Check did not reproduce the defect");
    assert.deepEqual(r.inventory, reviewerSkills, "Unexpected reviewer inventory");
    assert(r.calls[0].raw.includes("Review changes for shipping defects."));
    const child = r.sessions.find((s) => s.parent === r.id);
    const tools = main.messages.flatMap((m) => m.parts).filter((p) => p.type === "tool");
    assert(child && tools[2].state?.metadata.sessionID === child.id);
    const result = main.messages.at(-3);
    assert(
      result?.type === "synthetic" &&
        text(result.data.text, "background result").includes(
          'sessionID="' + child.id + '" state="completed"',
        ) &&
        child.idle <= main.idle,
      "Missing child result before final reply",
    );
    assert.deepEqual(
      tools.map((t) => t.name),
      ["skill", "execute", "subagent"],
    );
    assert.equal(
      rows.reduce((sum, row) => sum + row.toolCalls, 0),
      4,
    );
    assert(tools[0].name === "skill" && tools[0].state?.input.id === "code-review");
    assert(tools[1].name === "execute" && tools[1].state);
    assert.equal(object(JSON.parse(text(tools[1].state.content[0].text, "guide"))).content, guide);
    const file = child.messages.flatMap((m) => m.parts).find((p) => p.name === "execute");
    assert(file?.state);
    assert.equal(object(JSON.parse(text(file.state.content[0].text, "file"))).content, source);
  }
  const metrics = summarizeSessionTree(rows, {});
  for (const usage of metrics.byModel) {
    usage.billing = "unknown";
  }
  assert(
    !metrics.partialReasons.some((reason) => reason.startsWith("Missing usage")),
    "Missing token counts",
  );
  const completed = { status: "completed" as const, metrics, sessionId: r.id, wallMs: r.wallMs };
  return { r, completed };
}

function sessionReport({ r, completed }: ReturnType<typeof inspect>, index: number) {
  const judge = index === variants.length;
  return {
    role: judge ? "Judge" : variants[index],
    model: modelName(judge ? panel.judges[0].model : spec.variants[index].model),
    wallMs: r.wallMs,
    elapsedMs: r.elapsedMs,
    guide: judge ? null : guides[index].trim(),
    usage: { input: completed.metrics.tokens.input, output: completed.metrics.tokens.output },
    sessions: r.sessions
      .toSorted((a, b) => a.created - b.created)
      .map((s) => ({
        child: s.parent !== null,
        wallMs: s.idle >= s.created ? s.idle - s.created : null,
        tools: s.messages.flatMap((m) =>
          m.parts
            .filter((p) => p.type === "tool")
            .map((p) => ({
              name:
                p.name === "skill"
                  ? "Load code-review"
                  : p.name === "subagent"
                    ? "Ask subagent"
                    : s.parent
                      ? "Read shipping.js"
                      : "Read guide.txt",
              wallMs:
                p.time &&
                typeof p.time.completed === "number" &&
                typeof p.time.ran === "number" &&
                p.time.completed >= p.time.ran
                  ? p.time.completed - p.time.ran
                  : null,
            })),
        ),
      })),
  };
}
function review(root: string) {
  const workers = variants.map((role) => inspect(root, role, task.prompt));
  const candidates = workers.map(({ r }, i) => ({
    trialKey: trialKey(spec.cells[i]),
    output: r.output,
  }));
  const [{ plan, bundle }] = planGrades(candidates, task, panel, "", 1, []);
  return { workers, candidates, plan, prompt: ordinaryPrompt(task, bundle), bundle };
}
function scriptedGrade(bundle: ReturnType<typeof review>["bundle"]) {
  return JSON.stringify(
    bundle.candidates.map(({ label, output }) => {
      const found = output.includes("exactly 50");
      return {
        label,
        score: found ? 10 : 0,
        reason: found
          ? "Identifies the fee at 50 and gives the inclusive fix."
          : "Misses the fee at exactly 50.",
        defects: [{ id: "inclusive", found }],
        falseAlarms: [],
      };
    }),
  );
}
function run(root: string, image: string) {
  mkdirSync(root, { mode: 0o700 });
  const inputs = join(root, "inputs");
  mkdirSync(join(inputs, "repo"), { recursive: true });
  writeFileSync(join(inputs, "repo/shipping.js"), source);
  save(root, "task.json", fixture);
  const original = join(root, "library");
  mkdirSync(original);
  writeFileSync(join(original, "SKILL.md"), skill);
  for (const [i, name] of variants.entries()) {
    writeFileSync(join(original, "guide.txt"), guides[i]);
    cpSync(original, join(inputs, name), { recursive: true });
    capture(root, image, name, task.prompt);
  }
  writeFileSync(join(original, "guide.txt"), "Refreshed after review.\n");
  const { plan, prompt, bundle } = review(root);
  const reply = scriptedGrade(bundle);
  capture(root, image, "judge", prompt, {
    reply,
    save() {
      const { r } = inspect(root, "judge", prompt);
      save(root, "judgment.json", {
        plan,
        prompt,
        scores: verdict(r.output, plan.unblind, task.expect),
      });
    },
  });
  save(root, "complete.json", fingerprint(root));
}
function fingerprint(root: string) {
  return ["task", "basic", "boundary", "judge", "judgment"].map((file) =>
    sha256(read(root, file + ".json")),
  );
}
export function replay(root: string): EvalApiDeps {
  assert.deepEqual(
    JSON.parse(read(root, "complete.json")),
    fingerprint(root),
    "Missing or changed evidence",
  );
  assert.equal(
    read(root, "task.json"),
    JSON.stringify(fixture, null, 2),
    "Fixture definition changed",
  );
  assert.equal(read(root, "inputs/repo/shipping.js"), source);
  const { workers, candidates, plan, prompt, bundle } = review(root);
  const judge = inspect(root, "judge", prompt);
  assert.equal(judge.r.output, scriptedGrade(bundle), "Unexpected simulated judgment");
  const all = [...workers, judge];
  assert.equal(new Set(all.map((x) => x.r.image)).size, 1);
  assert.equal(new Set(all.map((x) => x.r.cid)).size, 3);
  const recorded = object(JSON.parse(read(root, "judgment.json")));
  const savedScores = list(recorded.scores, mapping);
  assert.equal(JSON.stringify(recorded.plan), JSON.stringify(plan));
  assert.equal(recorded.prompt, prompt);
  const scores = verdict(judge.r.output, plan.unblind, task.expect).map((s, i) => ({
    ...s,
    voteId: text(savedScores[i].voteId, "vote"),
  }));
  assert.equal(JSON.stringify(recorded.scores), JSON.stringify(scores));
  const runId = id(`${workers[0].r.started}-simulated`);
  const run: RunSnapshot = {
    runId,
    characters: new Map(candidates.map((c) => [c.trialKey, Array.from(c.output).length])),
    spec,
    panels: [panel],
    trials: workers.map(({ completed }, i) => ({
      ...spec.cells[i],
      reviewDigest: reviewDigest(candidates[i]),
      outcome: { ...completed, outputPath: variants[i] + ".json" },
    })),
    checks: workers.map(({ r }, i) => {
      assert(r.check);
      return {
        trialKey: candidates[i].trialKey,
        id: task.checks[0].id,
        status: r.check.exitCode === 0 ? "passed" : "failed",
        output: r.check.stdout.trimEnd(),
        wallMs: r.check.wallMs,
      };
    }),
    grades: [{ ...plan, ...judge.completed, scores }],
  };
  const details = questions.map((q) =>
    evaluateQuestion(parseQuestion(q), [run], { ...spec, panels: [panel] }),
  );
  const entry = catalogEntry({
    key: spec.eval,
    title: "Simulated code review",
    defaultJudgePanel: panel.id,
    process: [
      "Check the shipping policy",
      "Review with two skill copies",
      "Grade both reviews blind",
    ],
    runs: [run],
    tasks: spec.cases,
    registered: details.map((d) => d.question),
  });
  return {
    simulation: {
      task: task.prompt,
      source,
      revision: task.workspace[0].ref,
      runtime: "OpenCode 2.6.4",
      roles: all.map(sessionReport),
    },
    evals: (key) => (!key || key === spec.eval ? [entry] : []),
    listRuns: () => [runId],
    loadAllRuns: () => [run],
    loadRun: () => run,
    questions: (key) => details.filter((d) => !key || key === d.question.id),
    review: (_, trial) => candidates.find((c) => c.trialKey === trialKey(trial))?.output ?? null,
  };
}
if (import.meta.main) {
  const [action, root, arg, port] = Bun.argv.slice(2);
  if (!root || !["run", "replay", "serve"].includes(action)) {
    throw Error("run NEW_DIR IMAGE_ID | replay DIR | serve DIR VIEWER [PORT]");
  }
  if (action === "run") {
    run(root, arg);
  }
  const report = replay(root);
  if (action === "serve") {
    const server = startEvalServer({
      officeDir: root,
      webDir: arg,
      report,
      port: Number(port ?? 0),
    });
    process.stdout.write(server.url.href + "\n");
  } else {
    process.stdout.write(
      JSON.stringify({
        simulated: true,
        run: report.listRuns()[0],
        roles: report.simulation?.roles.map(({ role, wallMs, usage }) => ({
          role,
          wallMs,
          usage,
          priceUsd: null,
          chargedUsd: 0,
        })),
        questions: report.questions?.().map((d) => ({
          id: d.question.id,
          reviews: d.evidence.length,
          votes: d.evidence.flatMap((e) => e.voteIds).length,
        })),
      }) + "\n",
    );
  }
}
