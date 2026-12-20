import { fingerprint, id, InputError, list, object, text, unique } from "./parse.ts";
import { modelName } from "./model-name.ts";

export const retirementPolicy = { maxUsd: 3, perMonth: 1 } as const;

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
function participant(x: unknown) {
  const p = object(x, "id role model tokens usd missing");
  const model = p.model === null ? null : text(p.model, "model");
  check(!model || /^[^#\s]+\/[^#\s]+#[\w-]+$/.test(model), "Expected provider/model#effort");
  const tokens = p.tokens === null ? null : amount(p.tokens, "tokens", true);
  const usd = p.usd === null ? null : amount(p.usd, "participant cost");
  return {
    id: id(p.id),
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
function manifest(x: unknown) {
  const m = object(x, "ordinary pairs branch commit questionDigest missing");
  return {
    ordinary: amount(m.ordinary, "ordinary votes", true),
    pairs: amount(m.pairs, "pair votes", true),
    branch: text(m.branch, "branch"),
    commit: revision(m.commit),
    questionDigest: m.questionDigest === null ? null : fingerprint(m.questionDigest),
    missing: m.questionDigest === null ? text(m.missing, "reason for missing snapshot") : null,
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
function gate(x: unknown) {
  const g = object(x, "result evidence");
  check(g.result === "passed", "Reference gate must have passed");
  return { result: g.result, evidence: text(g.evidence, "reference gate evidence") };
}
function change(x: unknown) {
  const c = object(x, "date commits data claim gate recheck");
  const commits = list(c.commits, revision);
  const data = c.data === null ? null : text(c.data, "data change");
  check(commits.length || data, "Provide commits or data change");
  const date = day(c.date);
  const later = c.recheck === null ? null : recheck(c.recheck);
  check(!later || later.date >= date, "Recheck precedes change");
  return {
    date,
    commits,
    data,
    claim: text(c.claim, "claim"),
    gate: c.gate === null ? null : gate(c.gate),
    recheck: later,
  };
}
function decision(x: unknown) {
  const d = object(x);
  const reason = text(d.reason, "disposition reason");
  const status = choice(d.status, ["applied", "scheduled", "rejected"]);
  if (status === "applied") {
    object(x, "status reason change");
    return { status, reason, change: change(d.change) };
  }
  if (status === "scheduled") {
    object(x, "status reason trigger");
    return { status, reason, trigger: text(d.trigger, "schedule trigger") };
  }
  object(x, "status reason");
  return { status, reason };
}
function proposal(x: unknown) {
  const p = object(
    x,
    "id kind area title summary raisedBy citations check challenger retirement disposition",
  );
  const raisedBy = unique(list(p.raisedBy, id), (v) => v);
  const citations = list(p.citations, (v) => text(v, "citation"));
  check(raisedBy.length && citations.length, "Expected auditors and citations");
  const r = object(p.retirement, "reviews votes usd");
  const retirement = {
    reviews: amount(r.reviews, "retired reviews", true),
    votes: amount(r.votes, "retired votes", true),
    usd: r.usd === null ? null : amount(r.usd, "regrade cost"),
  };
  check(
    retirement.reviews || retirement.votes || retirement.usd === 0,
    "No retirement requires $0 regrade",
  );
  return {
    id: id(p.id),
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
    title: text(p.title, "title"),
    summary: text(p.summary, "summary"),
    raisedBy,
    citations,
    check: choice(p.check, ["verified", "overstated", "wrong", "interpretive"]),
    challenger: text(p.challenger, "challenger verdict"),
    retirement,
    disposition: p.disposition === null ? null : decision(p.disposition),
  };
}
export function parseAudit(x: unknown) {
  const a = object(x, "id date scope manifest participants proposals outcome baseline");
  const participants = unique(list(a.participants, participant), (p) => p.id);
  for (const role of ["auditor", "checker", "challenger"]) {
    check(
      participants.some((p) => p.role === role),
      `Missing ${role}`,
    );
  }
  const proposals = unique(list(a.proposals, proposal), (p) => p.id);
  const outcome = a.outcome === null ? null : text(a.outcome, "outcome");
  const date = day(a.date);
  for (const p of proposals) {
    check(
      p.raisedBy.every((key) => participants.some((v) => v.id === key && v.role === "auditor")),
      `Unknown auditor on ${p.id}`,
    );
    check(!outcome || p.disposition, `Missing disposition on ${p.id}`);
    if (p.disposition?.status === "applied") {
      check(p.disposition.change.date >= date, "Change precedes audit");
    }
  }
  const b = a.baseline === null ? null : object(a.baseline, "eval run proseCatches");
  return {
    id: id(a.id),
    date,
    scope: text(a.scope, "scope"),
    manifest: manifest(a.manifest),
    participants,
    proposals,
    outcome,
    baseline: b
      ? {
          eval: id(b.eval),
          run: id(b.run),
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
                retirement: p.retirement,
                ...p.disposition.change,
              },
            ]
          : [],
      ),
    )
    .sort((a, b) => b.date.localeCompare(a.date));
}
export function enforcePolicy(records: Array<AuditRecord>) {
  const months = new Map<string, number>();
  for (const { retirement: r, date, gate } of changes(records)) {
    if (!r.votes && !r.reviews) {
      continue;
    }
    check(gate?.result === "passed", "A passing reference gate is required");
    check(
      r.usd !== null && r.usd <= retirementPolicy.maxUsd,
      `Regrade cost required, maximum $${retirementPolicy.maxUsd}`,
    );
    const month = date.slice(0, 7);
    const total = (months.get(month) ?? 0) + 1;
    check(total <= retirementPolicy.perMonth, `Evidence retirement limit reached for ${month}`);
    months.set(month, total);
  }
}
export function editAudit(current: AuditRecord | undefined, action: string, input: unknown) {
  if (action === "create") {
    check(!current, "Audit already exists");
    const header = object(input, "id date scope manifest participants baseline");
    return parseAudit({ ...header, proposals: [], outcome: null });
  }
  check(current, "Audit not found");
  check(
    !current.outcome || action === "recheck",
    "Completed audit is immutable except for rechecks",
  );
  if (action === "finish") {
    return parseAudit({ ...current, outcome: text(object(input, "outcome").outcome, "outcome") });
  }
  const key = id(object(input).id);
  current = structuredClone(current);
  const old = current.proposals.find((p) => p.id === key);

  if (action === "propose") {
    check(!old?.disposition, "Proposal already decided");
    const p = object(
      input,
      "id kind area title summary raisedBy citations check challenger retirement",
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
  if (action === "decide") {
    check(!d, "Proposal already decided");
    const next = decision(object(input, "id disposition").disposition);
    check(!next.change?.recheck, "Record rechecks separately");
    old.disposition = next;
  } else {
    check(action === "recheck" && d?.status === "applied", "Expected applied change for recheck");
    const next = recheck(object(input, "id recheck").recheck);
    check(
      !d.change.recheck ||
        (d.change.recheck.result === "didn't hold" &&
          next.result === "reverted" &&
          next.date >= d.change.recheck.date),
      "Change already checked",
    );
    d.change.recheck = next;
  }
  return parseAudit(current);
}

export function auditSummary(a: AuditRecord) {
  const costs = a.participants.flatMap((p) => (p.usd === null ? [] : [p.usd]));
  const usd = costs.length ? costs.reduce((v, n) => v + n, 0) : null;
  const partial = costs.length < a.participants.length;
  const count = (key: string) => a.proposals.filter((p) => p.disposition?.status === key).length;
  const applied = count("applied"),
    scheduled = count("scheduled"),
    rejected = count("rejected");
  const counts = `${applied} applied · ${scheduled} scheduled · ${rejected} rejected`;
  return {
    id: a.id,
    date: a.date,
    status: a.outcome ? "complete" : "open",
    applied,
    scheduled,
    rejected,
    usd,
    partial,
    counts,
    cost: usd === null ? "Cost unknown" : `$${usd.toFixed(2)}${partial ? "*" : ""}`,
  };
}
export function auditReport(a: AuditRecord) {
  const names = new Map(a.participants.map((p) => [p.id, p.model ? modelName(p.model) : p.id]));
  const groups = ["applied", "scheduled", "rejected", "pending"].flatMap((status) => {
    const rows = a.proposals
      .filter((p) => (p.disposition?.status ?? "pending") === status)
      .map((p) => ({
        ...p,
        category: (p.kind === "fix" ? "Fix" : "Improvement") + " · " + p.area,
        subtitle: p.disposition?.trigger ?? "",
        details: [
          p.summary,
          "Why · " + (p.disposition?.reason ?? "Under review"),
          "Challenge · " + p.challenger,
          "Evidence (" + p.check + ") · " + p.citations.join("; "),
          "Raised by " + p.raisedBy.map((k) => names.get(k)).join(", "),
          ...(p.retirement.votes || p.retirement.reviews
            ? [
                `Would retire ${p.retirement.reviews} reviews and ${p.retirement.votes} votes · regrade ${p.retirement.usd === null ? "unknown" : "$" + p.retirement.usd.toFixed(2)}`,
              ]
            : []),
        ],
        raised: p.raisedBy.map((k) => names.get(k)).join(", "),
        why: p.disposition?.reason ?? "Under review",
      }));
    return rows.length ? [{ title: status[0].toUpperCase() + status.slice(1), rows }] : [];
  });
  return { ...auditSummary(a), scope: a.scope, outcome: a.outcome ?? "Audit in progress", groups };
}
