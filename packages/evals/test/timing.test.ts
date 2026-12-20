import { test, expect } from "bun:test";
import { forecast, wallTime } from "../src/core/timing.ts";
import type { TimedItem } from "../src/core/timing.ts";
import { id } from "../src/core/parse.ts";
import { newJob, progress, jobHistory } from "../src/core/jobs.ts";

function review(seconds: number): TimedItem {
  return {
    stage: 0,
    workers: 2,
    case: id("one"),
    role: "review",
    model: "p/m",
    basis: "same-case",
    finish: { p10S: seconds / 2, p50S: seconds, p90S: seconds * 2 },
  };
}
test("remaining wall time uses worker lanes, active time and serial judging", () => {
  const items = [review(8), review(5), review(4), { ...review(3), stage: 1, workers: 1 }];
  expect(forecast(items, 0, 0)).toEqual({
    finish: { p10S: 6, p50S: 12, p90S: 24 },
    basis: ["same-case"],
  });
  expect(
    forecast(
      items.map((i) => ({ ...i, workers: 1 })),
      0,
      0,
    ).finish?.p50S,
  ).toBe(20);
  expect(forecast([{ ...items[0], startedAt: 0 }, ...items.slice(2)], 5000, 5).finish?.p50S).toBe(
    12,
  );
  expect(wallTime([])({ kind: "judge", caseId: "one", model: "p/m", count: 1 })).toEqual({
    finish: null,
    basis: "no history",
  });
});
test("a late job remains overrun on completion and elapsed stops advancing", () => {
  const job = { ...newJob("run", "x", 1, 1000), ...forecast([review(5)], 1000, 0) };
  expect(jobHistory([job], 12_000, () => true).running[0]).toMatchObject({
    elapsedS: 11,
    overrun: true,
  });
  expect(
    jobHistory([progress(job, 12_000, { end: "completed" })], 20_000, () => false).recent[0],
  ).toMatchObject({ elapsedS: 11, overrun: true });
});
