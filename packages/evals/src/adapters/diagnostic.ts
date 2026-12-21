import { isAbsolute, join } from "node:path";
import { diagnosticAssessments } from "../core/diagnostic.ts";
import type { Diagnostic, Snapshot } from "../core/diagnostic.ts";
import { id, object, text } from "../core/parse.ts";
import type { Catalog, QuestionDetail } from "../core/questions.ts";
import { listRuns, loadRuns } from "./store.ts";
import { questionInputs } from "./questions.ts";

export type DiagnosticReader = (
  detail: QuestionDetail,
  catalog: Catalog,
  runs: Snapshot["runs"],
) => Diagnostic | undefined;

export function diagnosticSource(value?: string) {
  if (!value) {
    return;
  }
  try {
    const config = object(JSON.parse(value), "officeDir question diagnostic");
    const officeDir = text(config.officeDir, "diagnostic office");
    const question = id(config.question);
    const diagnostic = id(config.diagnostic);
    if (!isAbsolute(officeDir) || question === diagnostic) {
      return;
    }
    const root = join(officeDir, "evals");
    let snapshot: Snapshot | undefined;
    try {
      const [
        {
          questions: [original, all],
          catalog,
        },
      ] = questionInputs(root, [question, diagnostic]);
      if (original.quality && !original.references && !all.references) {
        snapshot = {
          original,
          all,
          catalog,
          runs: loadRuns(root, listRuns(root), original.selector.eval),
        };
      }
    } catch {
      // A missing or damaged snapshot must leave the primary office usable.
    }
    const read: DiagnosticReader = (detail, catalog, runs) => {
      if (detail.question.id !== question || !detail.quality || detail.question.references) {
        return;
      }
      try {
        if (snapshot) {
          return diagnosticAssessments(detail, catalog, runs, snapshot);
        }
      } catch {
        // The live question may have changed since the snapshot was taken.
      }
      return { status: "unavailable" };
    };
    return { officeDir, read };
  } catch {
    return;
  }
}
