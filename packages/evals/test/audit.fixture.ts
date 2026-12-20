import { audit as report } from "../src/core/audit.ts";
import type { RunSnapshot } from "../src/core/audit.ts";

export function audit(runs: ReadonlyArray<RunSnapshot>) {
  return report(runs, {
    ordinary: new Set(runs.flatMap((r) => r.grades.flatMap((g) => g.scores.map((s) => s.voteId)))),
    pairs: new Set(
      runs.flatMap(
        (r) => r.pairs?.flatMap((p) => (p.status === "completed" ? [p.voteId] : [])) ?? [],
      ),
    ),
  });
}
