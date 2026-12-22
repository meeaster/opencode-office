import { evaluateQuestion } from "../core/questions.ts";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { sha256 } from "../core/identity.ts";
import { digest } from "../core/pairs.ts";
import { parseQuestion } from "../core/question-schema.ts";
import { deriveEvidence } from "../core/evidence.ts";
import type { Rules } from "../core/evidence.ts";
import { fingerprint, id, list, object, parsePanel, text, parseVariant } from "../core/parse.ts";
import { claimAuditLedger } from "./approval.ts";
import { atomic, definitions, files, listRuns, loadAuditRuns } from "./store.ts";
import { evalCases, questions } from "./questions.ts";
import { processReference } from "./paths.ts";

function sources(root: string) {
  const selected = questions(root).map(({ body: _, budget: __, quality, ruleVersion, ...q }) => ({
    ...q,
    title: "Archived",
    decision: "Archived",
    area: "archive",
    quality: quality ?? undefined,
    ruleVersion: ruleVersion ?? undefined,
  }));
  const roster = definitions(join(root, "panels"), parsePanel);
  const references = new Map(
    roster.map((p) => [
      p.id,
      p.processReference ? processReference(root, join(root, p.processReference)) : "",
    ]),
  );
  const panels = roster.map((panel) => ({
    panel,
    process: sha256(references.get(panel.id) ?? ""),
  }));
  return { data: { questions: selected, panels }, references };
}
function parseRules(input: unknown): Rules {
  const r = object(input, "questions panels");
  const panels = list(r.panels, (value) => {
    const entry = object(value, "panel process");
    return { panel: parsePanel(entry.panel), process: fingerprint(entry.process) };
  });
  return {
    questions: list(r.questions, (q) => parseQuestion("---\n" + JSON.stringify(q) + "\n---\n")),
    // Rules recorded before every judge counted. Votes they left out can't have been lost.
    crossFamily: new Set(
      list(r.questions, (q) => object(q)).flatMap((q) =>
        q.judgePolicy === "cross-family" ? [id(q.id)] : [],
      ),
    ),
    panels: panels.map((p) => p.panel),
    processes: new Map(panels.map((p) => [p.panel.id, p.process])),
  };
}
function read(path: string) {
  return object(JSON.parse(readFileSync(path, "utf8")));
}
function directory(root: string) {
  return join(root, "audits", "evidence");
}
function observations(root: string, write: boolean) {
  const dir = directory(root),
    log = join(dir, "observations");
  const { data, references } = sources(root),
    key = digest(data);
  const current = parseRules(data);
  const entries = files(log, ".json").map((file, i) => {
    const entry = read(join(log, file));
    const at = Date.parse(text(entry.at, "observation date"));
    if (!Number.isFinite(at) || file !== sequence(i)) {
      throw Error("Invalid rule history");
    }
    return { at, key: fingerprint(entry.key) };
  });
  const changed = entries.at(-1)?.key !== key;
  if (changed && write) {
    const file = join(dir, "rules", key + ".json");
    if (!existsSync(file)) {
      atomic(file, JSON.stringify(data));
    }
    if (digest(read(file)) !== key) {
      throw Error("Invalid rule digest");
    }
    const at = new Date().toISOString();
    atomic(join(log, sequence(entries.length)), JSON.stringify({ at, key }));
    entries.push({ at: Date.parse(at), key });
  }
  return { current, references, key, changed: changed && !write, entries };
}
function sequence(i: number) {
  return String(i).padStart(10, "0") + ".json";
}
export function evidenceLock(root: string) {
  const dir = join(root, "audits");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return claimAuditLedger(dir);
}
export function observeRulesUnderLock(root: string) {
  observations(root, true);
}
export function recordRules(root: string) {
  using _lock = evidenceLock(root);
  observations(root, true);
}
function scan(root: string, write: boolean) {
  const { current, references, key, changed, entries } = observations(root, write);
  // Recording a new version must never forgive losses from the version it replaced.
  const periods = new Map<string, { from: number; until: number }>();
  for (const [i, e] of entries.entries()) {
    const from = periods.get(e.key)?.from ?? (i ? e.at : 0);
    periods.set(e.key, { from, until: entries[i + 1]?.at ?? Infinity });
  }
  // Unrecorded rules have applied to no grading yet, because grading records them first.
  const since = periods.get(key)?.from ?? (entries.length ? Infinity : 0);
  periods.delete(key);
  const history = [...periods].map(([hash, period]) => {
    const data = read(join(directory(root), "rules", hash + ".json"));
    if (digest(data) !== hash) {
      throw Error("Invalid rule digest");
    }
    return { rules: parseRules(data), ...period };
  });
  const runs = loadAuditRuns(root, listRuns(root));
  const cases = new Map(
    [
      ...new Set([
        ...runs.map((r) => r.spec.eval),
        ...current.questions.map((q) => q.selector.eval),
      ]),
    ].map((id) => [id, evalCases(root, id)]),
  );
  const variants = definitions(join(root, "variants"), parseVariant);
  const details = current.questions.map((q) =>
    evaluateQuestion(q, runs, {
      cases: cases.get(q.selector.eval) ?? [],
      panels: current.panels,
      references,
      variants,
    }),
  );
  const report = deriveEvidence(runs, details, cases, current, since, history);
  return { ...report, changed, key };
}

function inspect(root: string, mode: "read" | "record" | "legacy") {
  const { counts, losses, changed, key } = scan(root, mode !== "read");
  const path = join(directory(root), "legacy.json");
  if (mode === "legacy" && !existsSync(path)) {
    atomic(
      path,
      JSON.stringify(
        { at: new Date().toISOString(), rules: key, counts, exclusions: losses },
        null,
        2,
      ),
    );
  }
  const event = existsSync(path) ? read(path) : null;
  const known = new Set(event ? list(event.exclusions, (v) => digest(object(v))) : []);
  const pending = losses.filter((v) => !known.has(digest(v)));
  const votes = new Set(pending.filter((v) => v.kind !== "review").map((v) => v.record));
  const reviews = new Set(pending.filter((v) => v.kind === "review").map((v) => v.record));
  const missing = [
    votes.size && `${votes.size} vote${votes.size === 1 ? "" : "s"}`,
    reviews.size && `${reviews.size} review${reviews.size === 1 ? "" : "s"}`,
  ]
    .filter(Boolean)
    .join(" and ");
  const warning = [
    changed && "Rules changed, not yet recorded",
    missing &&
      `${missing} no longer count${votes.size + reviews.size === 1 ? "s" : ""} · no recorded change`,
  ]
    .filter(Boolean)
    .join(". ");
  return {
    report: {
      warning,
      counts,
      legacy: event ? { at: event.at, counts: event.counts, exclusions: known.size } : null,
      unacknowledged: {
        votes: votes.size,
        reviews: reviews.size,
        byReason: Object.fromEntries(
          [...Map.groupBy(pending, (p) => p.reason)].map(([reason, rows]) => [reason, rows.length]),
        ),
      },
    },
    votes,
  };
}
export function evidenceCheck(root: string, mode: "read" | "record" | "legacy" = "read") {
  if (mode === "read") {
    return inspect(root, mode).report;
  }
  using _lock = evidenceLock(root);
  return inspect(root, mode).report;
}
export function auditEvidenceUnderLock(root: string) {
  return inspect(root, "record");
}
