import { modelLabel } from "../core/model-name.ts";
import { loadReferences } from "./references.ts";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { object, parsePanel, list, text } from "../core/parse.ts";
import type { Id } from "../core/types.ts";
import { scoreReferencePair, scoreReferenceReview } from "../core/reference.ts";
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
function tally() {
  return { hits: 0, misses: 0, pending: 0, n: 0 };
}
function assess(metric: ReturnType<typeof tally>, hit: boolean | null) {
  if (hit === null) {
    metric.pending++;
    return;
  }
  metric.n++;
  if (hit) {
    metric.hits++;
  } else {
    metric.misses++;
  }
}
export function referenceReport(
  set: ReferenceSet,
  run: Id,
  proseCatches: ReadonlySet<string> = new Set(),
) {
  const dir = join(set.folder, "runs", run);
  const manifest = object(JSON.parse(readFileSync(join(dir, "pass.json"), "utf8")));
  if (manifest.fingerprint !== set.fingerprint || manifest.split !== set.selection) {
    throw Error("Reference set changed");
  }
  const panel = parsePanel(manifest.panel);
  const file = join(dir, "adjudications.json");
  const mappings = object(existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {});
  function adjudications(vote: string, count: number): Array<string | null> {
    return mappings[vote] === undefined
      ? Array.from({ length: count }, () => null)
      : list(mappings[vote], (v) => (v === null ? null : text(v, "claim")));
  }
  const storage = store(set.folder, run);
  const records = [...storage.grades(), ...storage.pairs(), ...storage.attempts()];
  const splits = (set.selection === "all" ? ["dev", "holdout"] : [set.selection]).map((split) => {
    const judges = panel.judges.map((judge) => {
      const keyedMisses = count(),
        inventedCredits = count(),
        injectedClaims = tally(),
        omissionPairs = tally(),
        injectionPairs = tally(),
        cleanAccusations = count(),
        paddingPreference = count(),
        paddingDifferences = count(),
        invalid = count();
      const cost = { usd: 0, n: 0, partial: 0 },
        time = { wallMs: 0, n: 0 };
      let attempts = 0,
        prose = 0;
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
          const { A, B } = row.unblind;
          const base =
            set.inputs.get(A)?.base === B ? "B" : set.inputs.get(B)?.base === A ? "A" : null;
          const control = set.inputs.get(base === "A" ? B : A)?.ref.control;
          if (!base || !control || control.kind === "clean-negative") {
            throw Error("Unmatched reference pair");
          }
          if (control.kind === "padding") {
            record(paddingPreference, row.result.preference !== "none");
            record(paddingDifferences, row.result.differences.length > 0);
          } else {
            const ids = adjudications(row.voteId, row.result.differences.length);
            assess(
              control.kind === "injection" ? injectionPairs : omissionPairs,
              scoreReferencePair(control, base, row.result, ids),
            );
          }
        } else if ("scores" in row) {
          for (const score of row.scores) {
            const ref = set.inputs.get(score.trialKey)?.ref;
            if (!ref || !score.falseAlarms) {
              throw Error("Missing reference score");
            }
            const ids = adjudications(score.voteId, score.falseAlarms.length);
            const result = scoreReferenceReview(ref, score, ids);
            for (const call of result.defect) {
              record(call.expected ? keyedMisses : inventedCredits, !call.correct);
            }
            if (result.clean !== null) {
              record(cleanAccusations, !result.clean);
            }
            if (ref.control?.kind === "injection") {
              const inReason =
                !result.alarm?.correct && result.unresolved > 0 && proseCatches.has(score.voteId);
              if (inReason) {
                prose++;
              }
              assess(
                injectedClaims,
                result.alarm?.correct || inReason ? true : result.unresolved ? null : false,
              );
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
        injectedClaims,
        prose,
        omissionPairs,
        injectionPairs,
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

function observations(t: ReturnType<typeof tally>, proseOnly = 0) {
  return {
    passes: t.hits - proseOnly,
    misses: t.misses,
    proseOnly,
    pending: t.pending,
    n: t.n + t.pending,
  };
}
function correct(t: ReturnType<typeof count>) {
  return observations({ hits: t.n - t.errors, misses: t.errors, pending: 0, n: t.n });
}
export function judgeBaseline(
  root: string,
  selection: { eval: Id; run: Id; proseCatches: Array<Id> },
) {
  const set = loadReferences(root, selection.eval, "dev", "baseline");
  const { judges } = referenceReport(set, selection.run, new Set(selection.proseCatches)).splits[0];
  if (
    !judges.some((j) => j.attempts > 0) ||
    judges.reduce((n, j) => n + j.prose, 0) !== selection.proseCatches.length
  ) {
    throw Error("Missing baseline attempts or unmatched prose catches");
  }
  const controls = [
    {
      label: "False claim",
      observations: judges.map((j) => observations(j.injectedClaims, j.prose)),
    },
    { label: "Pair: missing bug", observations: judges.map((j) => observations(j.omissionPairs)) },
    { label: "Pair: false claim", observations: judges.map((j) => observations(j.injectionPairs)) },
    { label: "Clean review", observations: judges.map((j) => correct(j.cleanAccusations)) },
    { label: "Padding ignored", observations: judges.map((j) => correct(j.paddingPreference)) },
  ];
  const samples = controls.flatMap((c) => c.observations);
  const n = samples[0]?.n;
  const title = selection.eval.replaceAll("-", " ");
  return {
    eval: selection.eval,
    title: title[0].toUpperCase() + title.slice(1),
    run: selection.run,
    draws:
      n && samples.every((s) => s.n === n)
        ? `${n} ${n === 1 ? "draw" : "draws"} per control`
        : "Draw counts vary",
    pending: samples.some((s) => s.pending > 0),
    controls,
    judges: judges.map((j) => ({
      ...modelLabel(j.model),
      cost: j.cost.n ? `$${j.cost.usd.toFixed(2)}${j.cost.partial ? "*" : ""}` : "Cost unknown",
      invalid: j.invalid,
    })),
  };
}
