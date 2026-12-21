import { diagnosticText } from "./redact.ts";
import { positive, fingerprint, id, InputError, list, object, text, unique } from "./parse.ts";
import { modelLabel } from "./model-name.ts";

import { unavailable } from "./audit-gate.ts";

function check<T>(ok: T, message: string): asserts ok {
  if (!ok) {
    throw new InputError(message);
  }
}
function choice<const T extends string>(x: unknown, options: Array<T>): T {
  const value = options.find((v) => v === x);
  check(value, `Expected one of: ${options.join(", ")}`);
  return value;
}
function amount(x: unknown, name: string, integer = false) {
  check(
    typeof x === "number" && Number.isFinite(x) && x >= 0 && (!integer || Number.isSafeInteger(x)),
    `Invalid ${name}`,
  );
  return x;
}
function day(x: unknown) {
  const s = text(x, "date");
  check(
    /^\d{4}-\d\d-\d\d$/.test(s) &&
      Number.isFinite(Date.parse(s)) &&
      new Date(s).toISOString().startsWith(s),
    "Expected calendar date YYYY-MM-DD",
  );
  return s;
}
function revision(x: unknown) {
  const s = text(x, "commit");
  check(/^[a-f0-9]{7,40}$/.test(s), "Expected Git commit");
  return s;
}
function reviewed(value: unknown, name: string) {
  const s = text(value, name);
  check(
    s.length <= 1200 &&
      diagnosticText(s) === s &&
      !/[\r\n\\]|\[redacted\]|(?:^|[^\w])\/|%2f|%5c|subagent-reports|session-reports|(?:ses|msg)_[\w-]+|hold[-_ ]?out|(?:^|\/)references\/|\.office\//i.test(
        s,
      ),
    `Unsafe public ${name}: use a short reviewed summary without private paths, identifiers or credentials`,
  );
  return s;
}
function publicId(value: unknown) {
  return id(reviewed(value, "ID"));
}
function citation(value: unknown) {
  const c = object(value);
  if (c.file !== undefined) {
    object(c, "file line");
    const file = reviewed(c.file, "file");
    check(
      /^(?:[a-z0-9_][\w.-]*\/)*[a-z0-9_][\w.-]*\.[a-z0-9]+$/i.test(file),
      "Expected repository-relative file",
    );
    return { file, line: positive(c.line, "line") };
  }
  object(c, "kind id");
  return {
    kind: choice(c.kind, ["audit", "case", "question", "run", "trial", "vote", "proposal"]),
    id: publicId(c.id),
  };
}
function formatCitation(c: ReturnType<typeof citation>) {
  return c.file ? `${c.file}:${c.line}` : `${c.kind} ${c.id}`;
}
function identity(x: unknown) {
  const model = reviewed(x, "model");
  check(/^[\w.-]+\/[\w.-]+#[\w-]+$/.test(model), "Expected provider/model#effort");
  return model;
}
type Member = { role: "auditor" | "checker" | "challenger"; model: string | null };
function validateRoster(members: Array<Member>) {
  for (const role of ["auditor", "checker", "challenger"]) {
    check(
      members.some((m) => m.role === role),
      `Missing ${role}`,
    );
  }
  const models = (role: string) =>
    members.flatMap((m) => (m.role === role && m.model ? [m.model.split("#")[0]] : []));
  const auditors = new Set(models("auditor"));
  check(
    !models("challenger").some((m) => auditors.has(m)),
    "Challenger must be independent of auditors",
  );
}
function publicMember({ role, model }: Member) {
  return { role, ...modelLabel(model) };
}
export function parseRoster(x: unknown) {
  const r = object(x, "auditors checker challenger");
  const members: Array<Member> = [
    ...unique(list(r.auditors, identity), (m) => m.split("#")[0]).map((model) => ({
      role: "auditor" as const,
      model,
    })),
    { role: "checker", model: identity(r.checker) },
    { role: "challenger", model: identity(r.challenger) },
  ];
  validateRoster(members);
  return members.map(publicMember);
}
function participant(x: unknown) {
  const p = object(x, "id role model tokens usd missing");
  const model = p.model === null ? null : identity(p.model);
  const tokens = p.tokens === null ? null : amount(p.tokens, "tokens", true);
  const usd = p.usd === null ? null : amount(p.usd, "participant cost");
  return {
    id: publicId(p.id),
    role: choice(p.role, ["auditor", "checker", "challenger"]),
    model,
    tokens,
    usd,
    missing:
      !model || tokens === null || usd === null
        ? text(p.missing, "reason for missing usage or identity")
        : null,
  };
}
const ids = (v: unknown) =>
  unique(
    list(v, (item) => text(item, "vote ID")),
    (item) => item,
  );
function manifest(x: unknown) {
  const m = object(x, "branch commit questionDigest questions ordinary pairs");
  const questions = unique(
    list(m.questions, (value) => {
      const q = object(value, "question ordinary pairs");
      return { question: id(q.question), ordinary: ids(q.ordinary), pairs: ids(q.pairs) };
    }),
    (q) => q.question,
  );
  return {
    branch: text(m.branch, "branch"),
    commit: revision(m.commit),
    questionDigest: fingerprint(m.questionDigest),
    questions,
    ordinary: new Set(questions.flatMap((q) => q.ordinary)).size,
    pairs: new Set(questions.flatMap((q) => q.pairs)).size,
  };
}
function recheck(x: unknown) {
  const r = object(x, "date result evidence");
  return {
    date: day(r.date),
    result: choice(r.result, ["held", "didn't hold", "reverted"]),
    evidence: text(r.evidence, "recheck evidence"),
  };
}
function change(x: unknown) {
  const c = object(x, "date commits data claim rechecks source");
  const commits = list(c.commits, revision);
  const data = c.data === null ? null : text(c.data, "data change");
  check(commits.length || data, "Provide commits or data change");
  const date = day(c.date);
  const rechecks = list(c.rechecks, recheck);
  check(
    rechecks.length <= 2 &&
      rechecks.every((v, i) =>
        i === 0
          ? v.date >= date
          : rechecks[0].result === "didn't hold" &&
            v.result === "reverted" &&
            v.date >= rechecks[0].date,
      ),
    "Invalid recheck history",
  );
  return {
    date,
    source: choice(c.source, ["recorded", "backfill"]),
    commits,
    data,
    claim: reviewed(c.claim, "claim"),
    rechecks,
  };
}
function recordDecision(input: unknown, backfill: boolean) {
  const d = object(input);
  if (d.status !== "applied") {
    check(!backfill, "Backfill requires an applied change");
    return decision(d);
  }
  const c = object(d.change);
  check(c.gate === undefined, unavailable);
  object(c, backfill ? "date commits data claim" : "commits data claim");
  const today = new Date().toISOString().slice(0, 10);
  const date = backfill ? day(c.date) : today;
  check(date <= today, "Future backfill date");
  return decision({
    ...d,
    change: { ...c, date, source: backfill ? "backfill" : "recorded", rechecks: [] },
  });
}
function decision(x: unknown) {
  const d = object(x);
  const reason = reviewed(d.reason, "disposition reason");
  const status = choice(d.status, ["applied", "scheduled", "rejected"]);
  if (status === "applied") {
    object(x, "status reason change");
    return { status, reason, change: change(d.change) };
  }
  if (status === "scheduled") {
    object(x, "status reason trigger");
    return { status, reason, trigger: reviewed(d.trigger, "schedule trigger") };
  }
  object(x, "status reason");
  return { status, reason };
}
function proposal(x: unknown) {
  const p = object(
    x,
    "id kind area title summary raisedBy citations evidence check challenger retirement disposition",
  );
  const raisedBy = unique(list(p.raisedBy, id), (v) => v);
  const citations = list(p.citations, citation);
  check(raisedBy.length && citations.length, "Expected auditors and citations");
  const r = object(p.retirement, "reviews votes");
  const retirement = {
    reviews: amount(r.reviews, "retired reviews", true),
    votes: amount(r.votes, "retired votes", true),
  };
  return {
    id: publicId(p.id),
    kind: choice(p.kind, ["fix", "improvement"]),
    area: choice(p.area, [
      "judges",
      "judge sessions",
      "cases",
      "reviewer runs",
      "questions and bars",
      "method",
      "site",
      "audit process",
    ]),
    title: reviewed(p.title, "title"),
    summary: reviewed(p.summary, "summary"),
    raisedBy,
    citations,
    evidence: list(p.evidence, (v) => text(v, "private evidence")),
    check: choice(p.check, ["verified", "overstated", "wrong", "interpretive"]),
    challenger: reviewed(p.challenger, "challenger verdict"),
    retirement,
    disposition: p.disposition === null ? null : decision(p.disposition),
  };
}
export function parseAudit(x: unknown) {
  const a = object(x, "id date scope manifest participants proposals outcome impact baseline");
  const participants = unique(list(a.participants, participant), (p) => p.id);
  validateRoster(participants);
  const impact = a.impact === null ? null : object(a.impact, "votesKept questionsNeedingEvidence");
  check(!!impact === (a.outcome !== null), "Only completed audits need impact");
  const proposals = unique(list(a.proposals, proposal), (p) => p.id);
  const outcome = a.outcome === null ? null : reviewed(a.outcome, "outcome");
  const date = day(a.date);
  for (const p of proposals) {
    check(
      p.raisedBy.every((key) => participants.some((v) => v.id === key && v.role === "auditor")),
      `Unknown auditor on ${p.id}`,
    );
    check(!outcome || p.disposition, `Missing disposition on ${p.id}`);
    if (p.disposition?.status === "applied") {
      check(p.disposition.change.date >= date, "Change precedes audit");
      check(!p.retirement.votes && !p.retirement.reviews, unavailable);
    }
  }
  const b = a.baseline === null ? null : object(a.baseline, "eval run proseCatches");
  return {
    id: publicId(a.id),
    date,
    scope: text(a.scope, "scope"),
    manifest: manifest(a.manifest),
    participants,
    proposals,
    outcome,
    impact: impact
      ? {
          votesKept: amount(impact.votesKept, "votes kept", true),
          questionsNeedingEvidence: amount(
            impact.questionsNeedingEvidence,
            "questions needing evidence",
            true,
          ),
        }
      : null,
    baseline: b
      ? {
          eval: publicId(b.eval),
          run: publicId(b.run),
          proseCatches: unique(list(b.proseCatches, id), (v) => v),
        }
      : null,
  };
}
export type AuditRecord = ReturnType<typeof parseAudit>;

export function changes(records: Array<AuditRecord>) {
  return records
    .flatMap((a) =>
      a.proposals.flatMap((p) =>
        p.disposition?.status === "applied"
          ? [
              {
                audit: a.id,
                id: p.id,
                title: p.title,
                retirement: { votes: 0, reviews: 0, usd: 0 },
                ...p.disposition.change,
              },
            ]
          : [],
      ),
    )
    .sort((a, b) => b.date.localeCompare(a.date));
}
export function editAudit(current: AuditRecord | undefined, action: string, input: unknown) {
  if (action === "create") {
    check(!current, "Audit already exists");
    const header = object(input, "id date scope manifest participants baseline");
    return parseAudit({ ...header, proposals: [], outcome: null, impact: null });
  }
  check(current, "Audit not found");
  check(
    !current.outcome || action === "recheck",
    "Completed audit is immutable except for rechecks",
  );
  if (action === "finish") {
    return parseAudit({ ...current, ...object(input, "outcome impact") });
  }
  const key = id(object(input).id);
  current = structuredClone(current);
  const old = current.proposals.find((p) => p.id === key);

  if (action === "propose") {
    check(!old?.disposition, "Proposal already decided");
    const p = object(
      input,
      "id kind area title summary raisedBy citations evidence check challenger retirement",
    );
    const candidate = proposal({ ...p, disposition: null });
    if (old) {
      Object.assign(old, candidate);
    } else {
      current.proposals.push(candidate);
    }
    return parseAudit(current);
  }
  check(old, "Proposal not found");
  const d = old.disposition;
  if (action === "decide" || action === "backfill") {
    check(!d, "Proposal already decided");
    old.disposition = recordDecision(
      object(input, "id disposition").disposition,
      action === "backfill",
    );
  } else {
    check(action === "recheck" && d?.status === "applied", "Expected applied change for recheck");
    const next = recheck(object(input, "id recheck").recheck);
    d.change.rechecks.push(next);
  }
  return parseAudit(current);
}

function displayDate(date: string) {
  return new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(date));
}
export function changeDays(records: Array<AuditRecord>) {
  const days = Object.groupBy(changes(records), (c) => c.date);
  return Object.entries(days).map(([date, items]) => {
    const rows = (items ?? []).map(({ audit, id, title, claim, retirement, rechecks }) => {
      const result = rechecks.at(-1)?.result ?? "awaiting";
      return {
        audit,
        id,
        title,
        claim,
        retirement,
        result,
        label: result === "awaiting" ? "Awaiting check" : capitalize(result),
      };
    });
    return {
      date,
      displayDate: displayDate(date),
      awaiting: rows.filter((c) => c.result === "awaiting").length,
      votes: rows.reduce((n, c) => n + c.retirement.votes, 0),
      reviews: rows.reduce((n, c) => n + c.retirement.reviews, 0),
      usd: rows.reduce((n, c) => n + c.retirement.usd, 0),
      rows,
    };
  });
}
const capitalize = (s: string) => s[0].toUpperCase() + s.slice(1);
export function auditSummary(a: AuditRecord) {
  const costs = a.participants.flatMap((p) => (p.usd === null ? [] : [p.usd]));
  const usd = costs.length ? costs.reduce((v, n) => v + n, 0) : null;
  const partial = costs.length < a.participants.length;
  const count = (key: string) => a.proposals.filter((p) => p.disposition?.status === key).length;
  return {
    id: a.id,
    date: a.date,
    displayDate: displayDate(a.date),
    status: a.outcome ? "complete" : "open",
    impact: a.impact,
    applied: count("applied"),
    scheduled: count("scheduled"),
    rejected: count("rejected"),
    usd,
    partial,
    cost: usd === null ? "Cost unknown" : `$${usd.toFixed(2)}${partial ? "*" : ""}`,
  };
}
export function auditReport(a: AuditRecord) {
  const auditors = a.participants.filter((p) => p.role === "auditor");
  const groups = ["applied", "scheduled", "rejected", "pending"].flatMap((status) => {
    const rows = a.proposals
      .filter((p) => (p.disposition?.status ?? "pending") === status)
      .map((p) => ({
        id: p.id,
        title: p.title,
        kind: capitalize(p.kind),
        area: capitalize(p.area),
        summary: p.summary,
        trigger: p.disposition?.trigger ?? null,
        why: p.disposition?.reason ?? "Under review",
        challenge: p.challenger,
        citations: p.citations.map(formatCitation),
        check: p.check,
        retirement: p.retirement,
        raisedBy: auditors.filter((v) => p.raisedBy.includes(v.id)).map(publicMember),
        auditorCount: auditors.length,
      }));
    return rows.length ? [{ status, title: capitalize(status), rows }] : [];
  });
  return {
    ...auditSummary(a),
    outcome: a.outcome ?? "Audit in progress",
    roster: a.participants.map(publicMember),
    rosterTitle: capitalize(a.id.replaceAll("-", " ")) + " auditors",
    groups,
  };
}
