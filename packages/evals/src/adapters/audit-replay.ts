import type { AuditRecord } from "../core/audit-record.ts";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { questionVotes } from "../core/audit.ts";
import { auditEvidenceUnderLock } from "./evidence.ts";
import { retirementPolicy, unavailable } from "../core/audit-gate.ts";
import { sha256, caseRevision } from "../core/identity.ts";
import { planner } from "../core/increment.ts";
import { pairVersion } from "../core/pairs.ts";
import { promptVersion } from "../core/blind.ts";
import { InputError } from "../core/parse.ts";
import { files, listRuns, loadAuditRuns } from "./store.ts";
import { evalCases, questionDetails } from "./questions.ts";

const kept = (ids: Array<string>, eligible: ReadonlySet<string>) =>
  new Set(ids.filter((id) => eligible.has(id))).size;
export function auditImpact(root: string, manifest: AuditRecord["manifest"]) {
  const details = questionDetails(root);
  const { ordinary, pairs } = questionVotes(details);
  return {
    votesKept:
      kept(
        manifest.questions.flatMap((q) => q.ordinary),
        ordinary,
      ) +
      kept(
        manifest.questions.flatMap((q) => q.pairs),
        pairs,
      ),
    questionsNeedingEvidence: details.filter((d) => d.status === "insufficient").length,
  };
}

function eligibility(root: string) {
  return questionDetails(root).map((detail) => {
    const { ordinary, pairs } = questionVotes([detail]);
    return {
      question: detail.question.id,
      ordinary: [...ordinary].sort(),
      pairs: [...pairs].sort(),
    };
  });
}

export function snapshotAudit(root: string) {
  const dir = join(root, "questions");
  const questionDigest = sha256(
    files(dir, ".md")
      .map((name) => `${sha256(readFileSync(join(dir, name), "utf8"))}  ${name}\n`)
      .join(""),
  );
  return { questionDigest, questions: eligibility(root) };
}

// Price the original affected requests once each with the dry-run planner. A changed
// case needs new reviews; a grade-only estimate would understate the replacement.
function estimate(root: string, retired: Set<string>) {
  const history = loadAuditRuns(root, listRuns(root));
  const work = planner(history, {}, null);
  const missing = new Set(retired);
  for (const run of history) {
    const cases = evalCases(root, run.spec.eval);
    for (const row of [...run.grades, ...(run.pairs ?? [])]) {
      if (row.status !== "completed") {
        continue;
      }
      const pair = "result" in row;
      const ids = pair ? [row.voteId] : row.scores.map((s) => s.voteId);
      if (!ids.some((v) => missing.has(v))) {
        continue;
      }
      const key = Object.values(row.unblind)[0]?.split("/").at(-1);
      const original = run.spec.cases.find((c) => key?.startsWith(c.id + "__"));
      const task = original && cases.find((c) => caseRevision(c) === caseRevision(original));
      if (!task || !work.judge(row.judge)) {
        return null;
      }
      const model = row.judge.model;
      const quote = work
        .evalPrices(run.spec.eval, cases)
        .grade(
          model,
          Object.keys(row.unblind).length,
          pair ? pairVersion(task) : promptVersion(task.rubric),
          pair,
        );
      if (!quote) {
        return null;
      }
      work.reserve([{ kind: "judge", model, quote }]);
      for (const vote of ids) {
        missing.delete(vote);
      }
    }
  }
  return missing.size ? null : work.total;
}

export function guardAudit(root: string) {
  const { report, votes } = auditEvidenceUnderLock(root);
  if (report.warning) {
    const usd = votes.size ? estimate(root, votes) : null;
    const cost = usd === null ? "unavailable" : `$${usd.toFixed(2)}`;
    throw new InputError(
      `${unavailable} ${report.warning}. Regrade estimate: ${cost} (cap $${retirementPolicy.maxUsd}).`,
    );
  }
}
