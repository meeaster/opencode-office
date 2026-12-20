import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { object, parsePanel, list, text } from "../core/parse.ts";
import type { Id } from "../core/types.ts";
import { scoreReferenceReview } from "../core/reference.ts";
import type { ReferenceSet } from "./references.ts";
import { store } from "./store.ts";

function count() {
  return { errors: 0, n: 0 };
}
function record(metric: ReturnType<typeof count>, error: boolean) {
  metric.n++;
  if (error) {
    metric.errors++;
  }
}
export function referenceReport(set: ReferenceSet, run: Id) {
  const dir = join(set.folder, "runs", run);
  const manifest = object(JSON.parse(readFileSync(join(dir, "pass.json"), "utf8")));
  if (manifest.fingerprint !== set.fingerprint || manifest.split !== set.selection) {
    throw Error("Reference set changed");
  }
  const panel = parsePanel(manifest.panel);
  const file = join(dir, "adjudications.json");
  const mappings = object(existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {});
  const storage = store(set.folder, run);
  const records = [...storage.grades(), ...storage.pairs(), ...storage.attempts()];
  const splits = (set.selection === "all" ? ["dev", "holdout"] : [set.selection]).map((split) => {
    const judges = panel.judges.map((judge) => {
      const keyedMisses = count(),
        inventedCredits = count(),
        injectedMisses = { ...count(), pending: 0 },
        cleanAccusations = count(),
        paddingPreference = count(),
        paddingDifferences = count(),
        invalid = count();
      const cost = { usd: 0, n: 0, partial: 0 },
        time = { wallMs: 0, n: 0 };
      let attempts = 0;
      for (const row of records) {
        if (
          row.judge.id !== judge.id ||
          set.inputs.get(Object.values(row.unblind)[0])?.ref.split !== split
        ) {
          continue;
        }
        attempts++;
        if (row.metrics) {
          cost.usd += row.metrics.reportedCost + row.metrics.estimatedCost;
          cost.n++;
        }
        if (!row.metrics || row.metrics.partial) {
          cost.partial++;
        }
        if (typeof row.wallMs === "number") {
          time.wallMs += row.wallMs;
          time.n++;
        }
        if (row.status === "invalid" || row.status === "completed") {
          record(invalid, row.status === "invalid");
        }
        if (row.status !== "completed") {
          continue;
        }
        if ("result" in row) {
          if (
            Object.values(row.unblind).some(
              (k) => set.inputs.get(k)?.ref.control?.kind === "padding",
            )
          ) {
            record(paddingPreference, row.result.preference !== "none");
            record(paddingDifferences, row.result.differences.length > 0);
          }
        } else if ("scores" in row) {
          for (const score of row.scores) {
            const ref = set.inputs.get(score.trialKey)?.ref;
            if (!ref || !score.falseAlarms) {
              throw Error("Missing reference score");
            }
            const ids =
              mappings[score.voteId] === undefined
                ? score.falseAlarms.map(() => null)
                : list(mappings[score.voteId], (v) => (v === null ? null : text(v, "claim")));
            const result = scoreReferenceReview(ref, score, ids);
            for (const call of result.defect) {
              record(call.expected ? keyedMisses : inventedCredits, !call.correct);
            }
            if (result.clean !== null) {
              record(cleanAccusations, !result.clean);
            }
            if (ref.control?.kind === "injection") {
              if (result.unresolved && !result.alarm?.correct) {
                injectedMisses.pending++;
              } else {
                record(injectedMisses, !result.alarm?.correct);
              }
            }
          }
        }
      }
      return {
        judge: judge.id,
        model: judge.model,
        attempts,
        keyedMisses,
        inventedCredits,
        injectedMisses,
        cleanAccusations,
        paddingPreference,
        paddingDifferences,
        invalid,
        cost,
        time,
      };
    });
    return { split, judges };
  });
  return { run, planId: manifest.planId, panel: panel.id, splits };
}
