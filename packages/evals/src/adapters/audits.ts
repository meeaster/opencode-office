import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomic, files } from "./store.ts";
import { claim } from "./approval.ts";
import { sha256 } from "../core/identity.ts";
import { id, InputError } from "../core/parse.ts";
import {
  auditReport,
  auditSummary,
  editAudit,
  enforcePolicy,
  parseAudit,
} from "../core/audit-record.ts";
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
  enforcePolicy(rows);
  return rows;
}
function update(root: string, key: string, action: string, path: string) {
  const input: unknown = JSON.parse(readFileSync(path, "utf8"), (_, v: unknown) =>
    typeof v === "string" ? evidence(v) : v,
  );
  const dir = join(root, "audits");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // All audits share the same calendar limit. Lock before reading any of them.
  const release = claim(dir, "ledger", sha256(crypto.randomUUID()));
  try {
    const records = readAudits(root);
    const current = records.find((a) => a.id === key);
    const next = editAudit(current, action, input);
    if (next.id !== key) {
      throw new InputError("Audit ID mismatch");
    }
    enforcePolicy([...records.filter((a) => a !== current), next]);
    atomic(join(dir, next.id + ".json"), JSON.stringify(next, null, 2) + "\n");
    return next;
  } finally {
    release();
  }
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
        `Retires ${p.retirement.reviews} reviews and ${p.retirement.votes} votes · ${p.retirement.usd === null ? "unknown" : `$${p.retirement.usd}`}`,
        ...(p.disposition?.change
          ? [p.disposition.change.claim, p.disposition.change.recheck?.result]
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
    !["show", "create", "propose", "decide", "recheck", "finish"].includes(action)
  ) {
    throw new InputError(
      "Expected audits list or audits show|create|propose|decide|recheck|finish ID",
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
