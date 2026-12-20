import { safeJson } from "./redaction.ts";
import { join } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { atomic, files } from "./store.ts";
import { InputError, id, object, list, text, positive } from "../core/parse.ts";
import type { Id } from "../core/types.ts";
import type { QuestionDetail } from "../core/questions.ts";

function setting(value: unknown) {
  if (value !== "personal" && value !== "work") {
    throw new InputError("Expected personal or work");
  }
  return value;
}
function date(value: unknown) {
  const at = text(value, "at");
  if (!Number.isFinite(Date.parse(at))) {
    throw new InputError("Invalid decision date");
  }
  return at;
}
function record(value: unknown) {
  const row = object(value, "version group ownerDecision evidence");
  const decision = object(row.ownerDecision, "setting choice note at");
  return {
    version: positive(row.version, "version"),
    group: id(row.group),
    evidence: object(row.evidence),
    ownerDecision: {
      setting: setting(decision.setting),
      choice: text(decision.choice, "choice"),
      note: text(decision.note, "note"),
      at: date(decision.at),
    },
  };
}
export function decisionHistory(root: string, key: Id) {
  const folder = join(root, "questions");
  const archive = join(folder, key + ".history.json");
  const previous = existsSync(archive)
    ? list(JSON.parse(readFileSync(archive, "utf8")), (v) => {
        const r = object(v);
        return {
          ...r,
          version: positive(r.version, "version"),
          at: date(r.at),
          rule: text(r.rule, "rule"),
          status: text(r.status, "status"),
          criteria: list(r.criteria, (c) => object(c)),
        };
      })
    : [];
  const records = files(folder, ".decision.json").flatMap((file) =>
    file.startsWith(key + "__")
      ? [record(JSON.parse(readFileSync(join(folder, file), "utf8")))]
      : [],
  );
  records.sort((a, b) => a.ownerDecision.at.localeCompare(b.ownerDecision.at));
  return { previous, records };
}
function choices(d: QuestionDetail, group: string) {
  if (d.question.ownerChoices) {
    if (group !== "overall") {
      throw new InputError("Expected group overall");
    }
    return { group: id(group), allowed: d.question.ownerChoices.map(String) };
  }
  if (d.question.references) {
    const item = d.comparisons.find(
      (c) => c.decision.criterionId === group || c.decision.modelId === group,
    );
    if (!item) {
      throw new InputError("Unknown judge group");
    }
    return { group: item.decision.criterionId, allowed: [item.base.effort, item.candidate.effort] };
  }
  const quality = d.quality;
  if (!quality) {
    throw new InputError("Expected a preference question");
  }
  if (d.question.compare.by === "model") {
    if (group !== "overall") {
      throw new InputError("Expected group overall");
    }
    return { group: id(group), allowed: quality.groups.flatMap((g) => [g.armKey, g.againstKey]) };
  }
  const g = quality.groups.find(
    (g) => g.id === group || g.model === group || g.model?.split("#")[0] === group,
  );
  if (!g) {
    throw new InputError("Unknown model group");
  }
  const comparison = d.comparisons.find((c) => c.decision.criterionId === g.id);
  return {
    group: g.id,
    allowed: comparison
      ? [comparison.base.effort, comparison.candidate.effort]
      : [g.armKey, g.againstKey],
  };
}
export function decide(root: string, key: Id, value: unknown, d: QuestionDetail | undefined) {
  const data = object(value, "group setting choice note");

  if (
    !d?.question.ruleVersion ||
    (!d.quality && !d.question.references && !d.question.ownerChoices)
  ) {
    throw new InputError("Expected a versioned decision question");
  }
  const { group, allowed } = choices(d, text(data.group, "group"));
  const choice = text(data.choice, "choice");
  if (!allowed.includes(choice)) {
    throw new InputError("Expected " + allowed.join(" or "));
  }
  const ownerDecision = {
    setting: setting(data.setting),
    choice,
    note: text(data.note, "note"),
    at: new Date().toISOString(),
  };
  const evidence = {
    rule: d.question.decision,
    status: d.status,
    confidence: d.confidence.value,
    arms: d.arms,
    criteria: d.criteria,
    quality: d.quality?.groups.map(({ pairs, ...summary }) => ({
      ...summary,
      voteIds: pairs.flatMap((p) => p.votes.map((v) => v.voteId)),
    })),
    reviews: d.evidence,
  };
  const entry = { version: d.question.ruleVersion, group, ownerDecision, evidence };
  atomic(join(root, "questions", `${key}__${crypto.randomUUID()}.decision.json`), safeJson(entry));
  return entry;
}
