import { judgeBaseline } from "./reference-report.ts";
import { snapshotAudit, replayAudit } from "./audit-replay.ts";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomic, files } from "./store.ts";
import { claimAuditLedger } from "./approval.ts";
import { id, InputError, object } from "../core/parse.ts";
import { auditReport, auditSummary, editAudit, parseAudit } from "../core/audit-record.ts";
import type { AuditRecord } from "../core/audit-record.ts";
import { evidence } from "./redaction.ts";

export function readAudits(root: string) {
  const dir = join(root, "audits");
  const rows = files(dir, ".json")
    .map((file) => {
      const a = parseAudit(JSON.parse(readFileSync(join(dir, file), "utf8")));
      if (file !== a.id + ".json") {
        throw Error("Audit filename mismatch");
      }
      return a;
    })
    .sort((a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id));

  return rows;
}
function update(root: string, key: string, action: string, path: string) {
  const value: unknown = JSON.parse(readFileSync(path, "utf8"), (_, v: unknown) =>
    typeof v === "string" ? evidence(v) : v,
  );
  const dir = join(root, "audits");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // All audits share the same calendar limit. Lock before reading any of them.
  using _lock = claimAuditLedger(dir);
  const records = readAudits(root);
  const current = records.find((a) => a.id === key);
  let input = object(value);
  if (action === "create") {
    const header = object(input);
    const source = object(header.manifest, "branch commit");
    input = { ...header, manifest: { ...source, ...snapshotAudit(root) } };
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
  if (
    action === "finish" ||
    action === "backfill" ||
    (action === "decide" && object(object(input).disposition).status === "applied")
  ) {
    replayAudit(root, next);
  }
  atomic(join(dir, next.id + ".json"), JSON.stringify(next, null, 2) + "\n");
  return next;
}
function markdown(a: AuditRecord) {
  const report = auditReport(a);
  return [
    `# ${a.date} · ${a.id} · ${report.cost}`,
    report.counts,
    report.outcome,
    ...report.groups.flatMap((g) => [
      `## ${g.title}`,
      ...g.rows.flatMap((p) => [
        `### ${p.id}. ${p.title} (${p.kind} · ${p.area})`,
        p.summary,
        p.why,
        p.subtitle,
        `Raised by ${p.raised}. ${p.check}: ${p.citations.join("; ")}`,
        `Challenge: ${p.challenger}`,
        `Retires ${p.retirement.reviews} reviews and ${p.retirement.votes} votes`,
        ...(p.disposition?.change
          ? [
              p.disposition.change.claim,
              ...p.disposition.change.rechecks.map((r) => `${r.date}: ${r.result}`),
            ]
          : []),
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
          .map((a) => `- ${a.date} · ${a.id} · ${a.status} · ${a.counts} · ${a.cost}`)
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
  const a = input
    ? update(root, auditId, action, input)
    : readAudits(root).find((row) => row.id === auditId);
  if (!a) {
    throw new InputError("Audit not found");
  }
  return format === "json"
    ? JSON.stringify({ ...a, status: auditSummary(a).status }, null, 2)
    : markdown(a);
}
