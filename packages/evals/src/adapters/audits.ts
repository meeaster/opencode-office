import { judgeBaseline } from "./reference-report.ts";
import { snapshotAudit, guardAudit, auditImpact } from "./audit-replay.ts";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomic, files } from "./store.ts";
import { evidenceLock, observeRulesUnderLock, evidenceCheck } from "./evidence.ts";
import { id, InputError, object, yaml } from "../core/parse.ts";
import {
  auditReport,
  auditSummary,
  editAudit,
  parseAudit,
  parseRoster,
} from "../core/audit-record.ts";
import type { AuditRecord } from "../core/audit-record.ts";
import { evidence } from "./redaction.ts";

function readInput(path: string) {
  return object(
    JSON.parse(readFileSync(path, "utf8"), (_, v: unknown) =>
      typeof v === "string" ? evidence(v) : v,
    ),
  );
}
export function currentRoster(root: string) {
  const path = join(root, "audits", "roster.yaml");
  return existsSync(path) ? yaml(readFileSync(path, "utf8"), parseRoster) : [];
}
export function readAudits(root: string) {
  const dir = join(root, "audits");
  const rows = files(dir, ".json")
    .map((file) => {
      const a = parseAudit(readInput(join(dir, file)));
      if (file !== a.id + ".json") {
        throw Error("Audit filename mismatch");
      }
      return a;
    })
    .sort((a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id));

  return rows;
}
function update(root: string, key: string, action: string, path: string) {
  const value = readInput(path);
  const dir = join(root, "audits");

  // All audits share the same calendar limit. Lock before reading any of them.
  using _lock = evidenceLock(root);
  if (
    action === "finish" ||
    action === "backfill" ||
    (action === "decide" && object(value.disposition).status === "applied")
  ) {
    guardAudit(root);
  } else {
    observeRulesUnderLock(root);
  }
  const records = readAudits(root);
  const current = records.find((a) => a.id === key);
  let input = value;
  if (action === "create") {
    const header = object(input);
    const source = object(header.manifest, "branch commit");
    input = { ...header, manifest: { ...source, ...snapshotAudit(root) } };
  }
  if (action === "finish" && current) {
    input = { ...object(value, "outcome"), impact: auditImpact(root, current.manifest) };
  }
  const next = editAudit(current, action, input);
  if (action === "create" && next.baseline) {
    try {
      judgeBaseline(root, next.baseline);
    } catch (error) {
      throw new InputError(
        "Invalid development baseline: check the run, fingerprint and adjudications",
        { cause: error },
      );
    }
  }
  if (next.id !== key) {
    throw new InputError("Audit ID mismatch");
  }
  const warning = action === "create" ? evidenceCheck(root).warning : undefined;
  atomic(join(dir, next.id + ".json"), JSON.stringify(next, null, 2) + "\n");
  return { a: next, warning };
}
function counts(a: ReturnType<typeof auditSummary>) {
  return `${a.applied} applied · ${a.scheduled} scheduled · ${a.rejected} rejected`;
}
function markdown(a: AuditRecord) {
  const report = auditReport(a);
  return [
    `# ${a.date} · ${a.id} · ${report.cost}`,
    counts(report),
    report.outcome,
    ...a.proposals.flatMap((p) => {
      const c = p.disposition?.change;
      return c
        ? [`${p.id} · ${c.date} · ${c.claim}`, ...c.rechecks.map((r) => `${r.date}: ${r.result}`)]
        : [];
    }),
    ...report.groups.flatMap((g) => [
      `## ${g.title}`,
      ...g.rows.flatMap((p) => [
        `### ${p.id}. ${p.title} (${p.kind} · ${p.area})`,
        p.trigger,
        p.summary,
        `Why · ${p.why}`,
        `Challenge · ${p.challenge}`,
        `Evidence (${p.check}) · ${p.citations.join("; ")}`,
        `Raised by ${p.raisedBy.map((m) => m.displayName + " · " + m.effort).join(", ")}`,
        p.retirement.votes || p.retirement.reviews
          ? `Would retire ${p.retirement.reviews} reviews and ${p.retirement.votes} votes`
          : "",
      ]),
    ]),
  ]
    .filter(Boolean)
    .join("\n\n");
}
export function auditCommand(
  root: string,
  action: string | undefined,
  key: string | undefined,
  input: string | undefined,
  format: string,
) {
  if (action === "list" && key === undefined && input === undefined) {
    const rows = readAudits(root).map(auditSummary);
    return format === "json"
      ? JSON.stringify(rows, null, 2)
      : rows
          .map((a) => `- ${a.date} · ${a.id} · ${a.status} · ${counts(a)} · ${a.cost}`)
          .join("\n") || "No audits";
  }
  if (
    !action ||
    !key ||
    !["show", "create", "propose", "decide", "backfill", "recheck", "finish"].includes(action)
  ) {
    throw new InputError(
      "Expected audits list or audits show|create|propose|decide|backfill|recheck|finish ID",
    );
  }
  if (action === "show" ? input !== undefined : !input) {
    throw new InputError("Audit writes require --input FILE; show takes no input");
  }
  const auditId = id(key);
  const { a, warning } = input
    ? update(root, auditId, action, input)
    : { a: readAudits(root).find((row) => row.id === auditId), warning: undefined };
  if (!a) {
    throw new InputError("Audit not found");
  }
  return format === "json"
    ? JSON.stringify({ ...a, status: auditSummary(a).status, warning }, null, 2)
    : [warning, markdown(a)].filter(Boolean).join("\n\n");
}
