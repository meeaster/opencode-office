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
        { grades: [{ score: 0, counted: true }] },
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
    const path = join(dir, "basic.json");
    const original = readFileSync(path, "utf8");
    writeFileSync(path, original.slice(0, -10));
    expect(() => replay(dir)).toThrow("changed evidence");
    const incomplete = original.replace('"truncated": false', '"truncated": true');
    expect(incomplete).not.toBe(original);
    writeFileSync(path, incomplete);
    const complete = join(dir, "complete.json");
    writeFileSync(
      complete,
      readFileSync(complete, "utf8").replace(sha256(original), sha256(incomplete)),
    );
    expect(() => replay(dir)).toThrow("truncated tool");
    const missing = original.replace('"input": 100', '"input": null');
    expect(missing).not.toBe(original);
    writeFileSync(path, missing);
    writeFileSync(
      complete,
      readFileSync(complete, "utf8").replace(sha256(incomplete), sha256(missing)),
    );
    expect(() => replay(dir)).toThrow("Missing token counts");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
