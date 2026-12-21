import { expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { replay } from "../fixture/review.ts";
import { startEvalServer } from "../src/adapters/server.ts";
import { createEvalApi } from "../src/core/web-api.ts";

import { sha256 } from "../src/core/identity.ts";
import { listRuns } from "../src/adapters/store.ts";

test("saved Office sessions support only isolated simulated reports", async () => {
  const root = process.env.SIMULATED_REVIEW;
  if (!root) {
    throw Error("Set SIMULATED_REVIEW to the completed disposable capture");
  }
  const dir = mkdtempSync(join(tmpdir(), "review-replay-"));
  try {
    cpSync(root, dir, { recursive: true });
    rmSync(join(dir, "library"), { recursive: true });
    expect(listRuns(dir)).toEqual([]);
    const report = replay(dir);
    const [id] = report.listRuns();
    expect(() => startEvalServer({ officeDir: dir, webDir: dir, report, port: 0 })).toThrow(
      "Viewer overlaps",
    );
    const api = createEvalApi(report);
    const get = async (path: string) => {
      const res = await api(new Request("http://localhost/api/" + path));
      expect(res.status).toBe(200);
      const raw = await res.text();
      expect(raw).not.toMatch(
        /sessionID|ses_|msg_|\/state\/|\/nix\/|\/home\/|\/tmp\/|apiKey|authorization|chat.completion|Candidate A/i,
      );
      const body: unknown = JSON.parse(raw);
      return body;
    };
    expect(await get("jobs")).toMatchObject({ simulated: true });
    expect(await get("questions/skill")).toMatchObject({ runs: [id], status: "insufficient" });
    expect(await get("runs/" + id)).toMatchObject({
      questions: [
        { id: "skill", reviews: 2, eligibleGrades: 2 },
        { id: "recall", reviews: 1, eligibleGrades: 1 },
      ],
      summary: { cost: { usd: null, partial: true } },
      trials: [
        {
          checks: [
            { id: "reproduce", status: "passed", output: "Fee at 50: 5 instead of 0. No edits." },
          ],
          grades: [{ score: 0, counted: true }],
        },
        { grades: [{ score: 10, counted: true }] },
      ],
      simulation: {
        roles: [
          { usage: { input: 700, output: 70 }, sessions: [{ child: false }, { child: true }] },
          { sessions: [{ child: false }, { child: true }] },
          { sessions: [{ tools: [] }] },
        ],
      },
    });
    expect(await get(`runs/${id}/trials/free-shipping__boundary__rep-1`)).toMatchObject({
      text: expect.stringContaining("exactly 50"),
    });
    expect((await api(new Request("http://localhost/api/runs/judge"))).status).toBe(404);
    const complete = join(dir, "complete.json");
    const manifest = readFileSync(complete, "utf8");
    for (const file of [
      "task.json",
      "basic.json",
      "boundary.json",
      "judge.json",
      "judgment.json",
      "complete.json",
      "inputs/basic/SKILL.md",
      "inputs/basic/guide.txt",
      "inputs/boundary/SKILL.md",
      "inputs/boundary/guide.txt",
      "inputs/repo/shipping.js",
    ]) {
      const path = join(dir, file);
      const original = readFileSync(path, "utf8");
      rmSync(path);
      expect(() => replay(dir)).toThrow("ENOENT");
      writeFileSync(path, original.slice(0, -1));
      expect(() => replay(dir)).toThrow();
      writeFileSync(path, original);
    }

    // Recompute the manifest to exercise the semantic checks independently.
    function reject(role: string, before: string, after: string, reason: string) {
      const path = join(dir, role + ".json");
      const original = readFileSync(path, "utf8");
      const changed = original.replace(before, () => after);
      expect(changed).not.toBe(original);
      writeFileSync(path, changed);
      writeFileSync(complete, manifest.replace(sha256(original), sha256(changed)));
      expect(() => replay(dir)).toThrow(reason);
      writeFileSync(path, original);
      writeFileSync(complete, manifest);
    }
    reject("basic", '"truncated": false', '"truncated": true', "truncated tool");
    reject("basic", '"input": 100', '"input": null', "Missing token counts");
    reject("basic", '"type": "synthetic"', '"type": "user"', "Missing child result");
    reject("basic", '"browser",', '"other",', "reviewer inventory");
    reject("basic", '"exitCode": 0', '"exitCode": 1', "Check did not reproduce");
    reject("basic", '"stdout": "Fee at 50: 5', '"stdout": "Fee at 50: 0', "check output");
    reject("basic", '"--no-env-file"', '"--other"', "check command");
    reject("judge", '"agent": "build"', '"agent": "general"', "Unexpected agent");
    reject("judge", '"effect": "deny"', '"effect": "allow"', "judge permissions");
    reject("judge", '"wallMs": ', '"wallMs": 9', "Inconsistent role timing");
    reject("judge", '"files": {}', '"files": {"work/repo":true}', "judge files");
    reject("judge", '"opencode",', '"code-review",', "judge inventory");
    reject("judge", "You are an AI agent", "Read the answer key", "judge system prompt");
    reject("judge", '"elapsedMs": ', '"elapsedMs": 9', "Inconsistent role timing");
    reject("judge", '"outcome": "succeeded"', '"outcome": "failed"', "Incomplete session");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
