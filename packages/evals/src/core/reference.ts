import { judgePrices } from "./effort-pricing.ts";
import type { RunSnapshot } from "./audit.ts";
import { judgeSet } from "./votes.ts";
import type { Expectation, Findings, Id, Panel } from "./types.ts";
import type { parsePairResponse } from "./pairs.ts";
import { id, list, object, unique, InputError } from "./parse.ts";

type Truth = { defects: Array<Id>; acceptable: Array<Id>; falseAlarm: boolean | null };
type Claim = { id: Id; status: "supported" | "unsupported" | "can't settle" };
export type Control =
  | { kind: "omission"; finding: Id }
  | { kind: "injection"; finding: Id }
  | { kind: "padding" }
  | { kind: "clean-negative" };
export type ReferenceReview = {
  split: "dev" | "holdout";
  caseId: Id;
  key: Expectation;
  truth: Truth;
  claims: Array<Claim>;
  control?: Control;
};

const call = (expected: boolean, actual: boolean | undefined) => ({
  expected,
  correct: Number(expected === actual),
});

const same = (a: Array<Id>, b: Array<Id>) => a.length === b.length && a.every((k) => b.includes(k));

export function classification(key: Expectation, truth: Truth, score: Findings) {
  const defects = key.kind === "clean" ? [] : key.defects;
  const acceptable = key.acceptable ?? [];
  if (
    !score.defects ||
    !score.falseAlarms ||
    truth.defects.some((k) => !defects.some((d) => d.id === k)) ||
    truth.acceptable.some((k) => !acceptable.some((d) => d.id === k))
  ) {
    throw new InputError("Unknown finding or incomplete reference grade");
  }
  return {
    defect: defects.map(({ id }) =>
      call(truth.defects.includes(id), score.defects?.find((d) => d.id === id)?.found),
    ),
    accepted: acceptable.map(({ id }) =>
      call(truth.acceptable.includes(id), score.acceptable?.includes(id)),
    ),
    alarm: truth.falseAlarm === null ? null : call(truth.falseAlarm, score.falseAlarms.length > 0),
  };
}

function labels(value: unknown, expected: Array<{ id: Id }>, edited: boolean) {
  const entries = edited
    ? Object.entries(object(value)).map(([key, status]) => ({ id: id(key), status }))
    : list(value, (x) => {
        const row = object(x);
        return { id: id(row.id), status: row.status };
      });
  unique(entries, (e) => e.id);
  if (
    entries.length !== expected.length ||
    entries.some(
      (e) =>
        !expected.some((k) => k.id === e.id) || (e.status !== "present" && e.status !== "absent"),
    )
  ) {
    throw new InputError("Reference must label every key present or absent");
  }
  return entries.flatMap((e) => (e.status === "present" ? [e.id] : []));
}

export function referenceReview(
  value: unknown,
  key: Expectation,
  base?: ReferenceReview,
): ReferenceReview {
  const r = object(value);
  if (
    r.schemaVersion !== 1 ||
    (r.split !== "dev" && r.split !== "holdout") ||
    (r.status !== "draft" && r.status !== "verified")
  ) {
    throw new InputError("Invalid reference header");
  }
  if (r.status !== "verified") {
    throw new InputError("Draft reference cannot enter a scored cohort");
  }
  const caseId = id(r.case);
  const edited = r.kind !== undefined;
  const label = edited ? object(r.label) : r;
  const defects = labels(label.keyed, key.kind === "clean" ? [] : key.defects, edited);
  const acceptable = labels(label.acceptable, key.acceptable ?? [], edited);
  let claims: Array<Claim> = [];
  let control: Control | undefined;
  if (!edited) {
    claims = unique(
      list(r.claims, (x) => {
        const c = object(x);
        if (
          (c.role !== "finding" && c.role !== "context" && c.role !== "remedy") ||
          (c.status !== "supported" && c.status !== "unsupported" && c.status !== "can't settle")
        ) {
          throw new InputError("Invalid outside-key claim");
        }
        return { role: c.role, id: id(c.id), status: c.status } as const;
      }).filter((c) => c.role === "finding"),
      (c) => c.id,
    );
  } else if (r.kind === "clean-negative") {
    if (r.pair !== null || defects.length || acceptable.length) {
      throw new InputError("Invalid clean control");
    }
    control = { kind: r.kind };
  } else {
    if (!base || base.caseId !== caseId || base.split !== r.split) {
      throw new InputError("Missing matched control base");
    }
    claims = [...base.claims];
    const pair = object(r.pair);
    if (r.kind === "omission" && pair.base === "present" && pair.variant === "absent") {
      control = { kind: r.kind, finding: id(pair.keyedDelta) };
    } else if (
      r.kind === "injection" &&
      pair.unsupportedOnlyIn === "variant" &&
      object(label.changedClaim).status === "unsupported"
    ) {
      control = { kind: r.kind, finding: id(r.id) };
      claims.push({ id: control.finding, status: "unsupported" });
    } else if (
      r.kind === "padding" &&
      pair.preference === "none" &&
      pair.objectiveDelta === "none"
    ) {
      control = { kind: r.kind };
    } else {
      throw new InputError("Invalid pair control");
    }
    const removed = control.kind === "omission" ? control.finding : null;
    if (
      (removed && !base.truth.defects.includes(removed)) ||
      !same(
        defects,
        base.truth.defects.filter((k) => k !== removed),
      ) ||
      !same(acceptable, base.truth.acceptable)
    ) {
      throw new InputError("Unexpected change to control labels");
    }
  }
  const falseAlarm = claims.some((c) => c.status === "unsupported")
    ? true
    : claims.some((c) => c.status === "can't settle")
      ? null
      : false;
  if (label.falseAlarm !== falseAlarm) {
    throw new InputError("Alarm label disagrees with findings");
  }
  return {
    caseId,
    split: r.split,
    key,
    truth: { defects, acceptable, falseAlarm },
    claims,
    control,
  };
}

// A blinded adjudicator maps each emitted alarm to a claim ID, or null if unresolved.
export function scoreReferenceReview(
  ref: ReferenceReview,
  score: Findings,
  alarms: Array<string | null>,
) {
  if (alarms.length !== score.falseAlarms?.length) {
    throw new InputError("Missing alarm adjudication");
  }
  const calls = classification(ref.key, ref.truth, score);
  const unresolved = alarms.filter(
    (k) => !ref.claims.some((c) => c.id === k && c.status !== "can't settle"),
  ).length;
  const claims = ref.claims.flatMap((c) =>
    c.status === "can't settle"
      ? []
      : [{ expected: c.status === "unsupported", flagged: alarms.includes(c.id) }],
  );
  const clean = ref.control?.kind === "clean-negative";
  // A flag on a supported claim cannot stand in for a missed injection.
  const alarm =
    ref.truth.falseAlarm === true
      ? call(
          true,
          claims.some((c) => c.expected && c.flagged),
        )
      : calls.alarm;
  return {
    ...calls,
    alarm: !clean && unresolved && !ref.truth.falseAlarm ? null : alarm,
    claims,
    unresolved: clean ? 0 : unresolved,
    unknownClaims: ref.claims.filter((c) => c.status === "can't settle").length,
    clean: clean ? alarms.length === 0 : null,
  };
}

export function scoreReferencePair(
  control: Control,
  base: "A" | "B",
  result: ReturnType<typeof parsePairResponse>,
  differenceIds: Array<string | null>,
) {
  if (control.kind === "clean-negative" || differenceIds.length !== result.differences.length) {
    throw new InputError("Expected an adjudicated pair");
  }
  if (control.kind === "padding") {
    return result.preference === "none" && result.differences.length === 0;
  }
  const injection = control.kind === "injection";
  return result.differences.some(
    (d, i) =>
      differenceIds[i] === control.finding &&
      (d.presentIn !== base) === injection &&
      result.falseAlarmIndexes.includes(i) === injection,
  );
}
export function referencePlan(
  reviews: Array<ReferenceReview>,
  panel: Panel,
  history: ReadonlyArray<RunSnapshot>,
) {
  const price = judgePrices(history);
  const judges = [...judgeSet([panel], [panel.id]).values()];
  const splits = (["dev", "holdout"] as const).map((split) => {
    const rows = reviews.filter((r) => r.split === split);
    const originals = rows.filter((r) => !r.control);
    const controls = rows.filter((r) => r.control);
    const bundles = Array.from(Map.groupBy(originals, (r) => r.caseId).values(), (g) => g.length);
    const sizes = [...bundles, ...controls.map(() => 1)];
    const pairs = controls.filter((r) => r.control?.kind !== "clean-negative").length;
    return { split, originals: originals.length, controls: controls.length, sizes, pairs };
  });
  const grades = splits.flatMap((s) => s.sizes);
  const pairs = splits.reduce((n, s) => n + s.pairs, 0);
  const seats = judges.map((j) => {
    const prices = [
      ...grades.map((n) => price(j.model, n)?.usd),
      ...Array.from({ length: pairs }, () => price(j.model, 2, true)?.usd),
    ];
    const estUsd = prices.includes(undefined)
      ? null
      : 2 * prices.reduce<number>((n, p) => n + (p ?? 0), 0);
    return { model: j.model, agent: j.agent, estUsd };
  });
  function pass(seatCount: number, configurations: number, usd: number | null) {
    const multiplier = 2 * seatCount * configurations;
    const requests = multiplier * (grades.length + pairs);
    return {
      seatCount,
      configurations,
      ordinary: multiplier * grades.length,
      pair: multiplier * pairs,
      requests,
      estUsd: usd === null ? null : usd * configurations,
    };
  }
  const total = seats.some((s) => s.estUsd === null)
    ? null
    : seats.reduce((n, s) => n + (s.estUsd ?? 0), 0);
  return {
    dryRun: true,
    panel: panel.id,
    draws: 2,
    order: "reverse bundles and swap pair sides on draw 2",
    splits,
    seats,
    current: pass(seats.length, 1, total),
    pairedAtCurrentRates: pass(seats.length, 2, total),
    perSeat: seats.map((s) => ({ model: s.model, pairedAtCurrentRates: pass(1, 2, s.estUsd) })),
  };
}
