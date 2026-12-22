import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { saveSession } from "../src/adapters/lenses.ts";
import { summarizeSessionTree } from "../src/core/metrics.ts";
import { clumsy, good, lensOffice, lensReply } from "./lenses.fixture.ts";

// Previews only: a live session needs containers, which build.integration.ts covers.
function fixture() {
  const o = lensOffice();
  for (const [variant, files] of [
    ["terra", good],
    ["opus", clumsy],
  ] as const) {
    o.build({ variant, files });
  }
  o.write(
    "evals/panels/pair.yaml",
    JSON.stringify({
      id: "pair",
      judges: ["gpt-judge", "claude-judge"].map((name) => ({
        id: name,
        model: `simulated/${name}#medium`,
      })),
    }),
  );
  const cliWith = (extra: Record<string, string>, ...args: Array<string>) => {
    const child = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        "--config=/dev/null",
        join(import.meta.dir, "../src/cli.ts"),
        ...args,
      ],
      {
        cwd: o.office,
        env: {
          HOME: o.office,
          OFFICE_DIR: o.office,
          OFFICE_EVALS_SIMULATED_PROVIDER: "/dev/null",
          PATH: process.env.PATH,
          ...extra,
        },
      },
    );
    return {
      code: child.exitCode,
      stdout: child.stdout.toString(),
      stderr: child.stderr.toString(),
    };
  };
  const cli = (...args: Array<string>) => cliWith({}, ...args);
  const review = (...args: Array<string>) =>
    cli(
      ..."grade --lenses --question best-builder --case shout --bootstrap-usd 0.1".split(" "),
      ...args,
    );
  const preview = (...args: Array<string>) => {
    const p = review("--budget", "1", "--dry-run", ...args);
    expect(p.stderr).toContain("Plan ID:");
    const data: {
      timeoutSeconds: number;
      requests: Array<{ key: string; judge: string; builds: Record<string, string> }>;
      notRequested: { failedBefore: Array<{ key: string }>; ineligibleBuilds: Array<object> };
      stops: Array<string>;
    } = JSON.parse(p.stdout);
    return { ...data, plan: /Plan ID: ([a-f0-9]{64})/.exec(p.stderr)?.[1] ?? "" };
  };
  return { o, cli, cliWith, review, preview, [Symbol.dispose]: () => o[Symbol.dispose]() };
}

test("a session runs only under the plan that was previewed", () => {
  using f = fixture();
  const first = f.preview();
  expect(first.requests.map((r) => r.judge)).toEqual([
    "simulated/gpt-judge#medium",
    "simulated/claude-judge#medium",
  ]);
  expect(first.timeoutSeconds).toBe(2700);
  expect(f.preview().plan).toBe(first.plan);
  expect(f.review("--budget", "1").code).toBe(6);
  expect(f.review("--budget", "2", "--plan", first.plan).code).toBe(6);
  expect(f.review("--budget", "1", "--timeout", "60", "--plan", first.plan).code).toBe(6);
  f.o.write("evals/definitions/features/checks/shout/check.test.ts", "// corrected\n");
  expect(f.preview().notRequested.ineligibleBuilds).toHaveLength(2);
  expect(f.review("--budget", "1", "--plan", first.plan).code).toBe(6);
  expect(readdirSync(join(f.o.root, "runs/1797800000000-builds"))).not.toContain("lens-sessions");
});

test("budget, quota and earlier failures each stop new sessions", () => {
  using f = fixture();
  const tight = f.preview("--budget", "0.15");
  expect(tight.requests).toEqual([]);
  expect(tight.stops.join()).toContain("budget_stopped");
  const [request] = f.o.plan().requests;
  const spent = { wallMs: 5, metrics: summarizeSessionTree([], {}), sessionId: "s" };
  saveSession(f.o.root, request, { status: "timed_out", ...spent });
  const failed = f.preview();
  expect(failed.requests).toHaveLength(1);
  expect(failed.notRequested.failedBefore).toMatchObject([{ key: request.lens.key }]);
  const named = f.preview("--only-keys", request.lens.key);
  expect(named.requests.map((r) => r.key)).toEqual([request.lens.key]);
  saveSession(f.o.root, request, {
    status: "quota_exhausted",
    provider: "simulated",
    model: request.plan.judge.model,
    message: "Limit reached",
    ...spent,
  });
  const held = f.preview();
  expect(held.requests).toEqual([]);
  expect(held.stops.join()).toContain("quota_exhausted: simulated");
  expect(f.review("--dry-run", "--budget", "1", "--only-keys", "unknown").code).toBe(6);
});

test("the answer reads from saved files, judging counts as cost, and review commands refuse builds", async () => {
  using f = fixture();
  await f.o.judge((s) => lensReply(s, (p) => ({ score: p.includes("doShout") ? 2 : 5 })));
  const answer = f.cli("questions", "best-builder").stdout;
  expect(answer).toContain("Lens | Opus 5.6 · medium (too early) | Terra 6.1 · medium (too early)");
  expect(answer).toContain("would merge 1 of 1");
  expect(
    JSON.parse(f.cli("report", "1797800000000-builds", "--format", "json").stdout).costs.judge.usd,
  ).toBeCloseTo(0.1);
  for (const args of [
    ["grade", "--pairwise", "--question", "best-builder", "--dry-run"],
    ["grade", "--listwise", "--question", "best-builder", "--dry-run"],
    ["run", "--question", "best-builder", "--dry-run"],
  ]) {
    const refused = f.cli(...args);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("grade --lenses");
  }
  // Rule records are written before live work, so a profile question has to survive them.
  expect(f.cli("evidence-check", "--record-rules", "--format", "json").code).toBe(0);
});

test("a resumed run refuses check files that differ from the plan it was approved under", () => {
  using f = fixture();
  const resume = () =>
    f.cli(
      ..."run --resume 1797800000000-builds --case yell --variants terra --bootstrap-usd 1 --budget 50 --dry-run".split(
        " ",
      ),
    );
  // The fixture's builders are real models, which need a sign-in this machine doesn't have.
  expect(resume().stderr).toContain("subscription sign-in");
  f.o.write("evals/definitions/features/checks/yell/check.test.ts", "// corrected\n");
  const refused = resume();
  expect(refused.code).toBe(6);
  expect(refused.stderr).toContain("The checks of yell changed since this run was approved");
  expect(refused.stderr).not.toContain("Plan ID:");
});

test("a preview refuses a sign-in that can't enter a container, before giving a plan", () => {
  using f = fixture();
  f.o.write(
    "evals/panels/pair.yaml",
    JSON.stringify({
      id: "pair",
      judges: [
        { id: "gpt", model: "openai/gpt-6.3-astra#medium" },
        { id: "opus", model: "claude-agent/opus#medium" },
      ],
    }),
  );
  const refused = f.review("--budget", "1", "--dry-run");
  expect(refused.code).toBe(1);
  expect(refused.stderr).toContain(
    "Containers need an active subscription sign-in. Connect openai first",
  );
  expect(refused.stderr).not.toContain("Plan ID:");
});

test("a preview refuses an image with other agent versions than this machine's", () => {
  using f = fixture();
  const { office } = f.o;
  f.o.write(
    "evals/panels/pair.yaml",
    JSON.stringify({
      id: "pair",
      judges: [
        { id: "gpt", model: "openai/gpt-6.3-astra#medium" },
        { id: "opus", model: "claude-agent/opus#medium" },
      ],
    }),
  );
  const expires = Date.now() + 7_200_000;
  const db = new Database(join(office, "host.db"), { create: true });
  db.run("CREATE TABLE credential(integration_id,active,time_created,value)");
  for (const [provider, value] of [
    ["openai", { type: "oauth", access: "fixture-access", refresh: "fixture-refresh", expires }],
    ["claude-agent", { type: "external", methodID: "claude-login" }],
  ] as const) {
    db.run("INSERT INTO credential VALUES (?,1,1,?)", [provider, JSON.stringify(value)]);
  }
  db.close();
  mkdirSync(join(office, "claude"));
  const claudeAiOauth = { accessToken: "fixture-access-2", expiresAt: expires };
  writeFileSync(join(office, "claude/.credentials.json"), JSON.stringify({ claudeAiOauth }));
  const bin = join(office, "bin");
  mkdirSync(bin);
  const stub = (name: string, body: string) =>
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  stub("opencode", "echo 'opencode v2.6.6'");
  stub("claude", "echo '2.1.354 (Claude Code)'");
  const preview = (opencode: string, claude: string) => {
    const said = `opencode opencode v${opencode}\nclaude ${claude} (Claude Code)`;
    stub("docker", `[ "$1" = run ] && printf '%s\\n' '${said}'; true`);
    return f.cliWith(
      {
        PATH: `${bin}:${process.env.PATH}`,
        OPENCODE_DB: join(office, "host.db"),
        CLAUDE_CONFIG_DIR: join(office, "claude"),
        OPENCODE_CLAUDE_PATH: "",
      },
      ..."grade --lenses --question best-builder --case shout --bootstrap-usd 0.1".split(" "),
      ..."--budget 1 --dry-run".split(" "),
    );
  };
  for (const [opencode, claude, message] of [
    ["2.6.4", "2.1.354", "OpenCode is 2.6.4 in the build image and 2.6.6 here. Rebuild"],
    ["2.6.6", "2.1.353", "Claude Code is 2.1.353 in the build image and 2.1.354 here. Rebuild"],
  ]) {
    const refused = preview(opencode, claude);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain(message);
    expect(refused.stderr).not.toContain("Plan ID:");
  }
  const same = preview("2.6.6", "2.1.354");
  expect(same.stderr).toContain("Plan ID:");
  expect(same.code).toBe(0);
});
