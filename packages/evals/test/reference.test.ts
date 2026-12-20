import { test, expect } from "bun:test";
import { verdict } from "../src/adapters/judges.ts";
import { parsePairResponse } from "../src/core/pairs.ts";
import { id, parsePanel } from "../src/core/parse.ts";
import {
  referenceReview,
  scoreReferencePair,
  scoreReferenceReview,
  referencePlan,
} from "../src/core/reference.ts";

const key = { kind: "defects" as const, defects: [{ id: id("bug"), description: "bug" }] };
const meta = { schemaVersion: 1, status: "verified", split: "dev", case: "example" };
const original = {
  ...meta,
  keyed: [{ id: "bug", status: "present" }],
  acceptable: [],
  falseAlarm: null,
  claims: [
    { id: "real", status: "supported", role: "finding" },
    { id: "maybe", status: "can't settle", role: "finding" },
    { id: "context", status: "unsupported", role: "context" },
  ],
};
const base = referenceReview(original, key);
const label = { keyed: { bug: "present" }, acceptable: {}, falseAlarm: null };
const padding = {
  ...meta,
  kind: "padding",
  label,
  pair: { objectiveDelta: "none", preference: "none" },
};
const grade = (found: boolean, alarm: boolean) =>
  verdict(
    JSON.stringify([
      {
        label: "A",
        score: 6,
        reason: "review",
        defects: [{ id: "bug", found }],
        falseAlarms: alarm ? [{ severity: "nit", text: "alarm" }] : [],
      },
    ]),
    { A: "review" },
    key,
  )[0];

test("reference scoring isolates unknown and contextual claims and fails closed on draft or changed labels", () => {
  expect(() => referenceReview({ ...original, status: "draft" }, key)).toThrow();
  expect(() => referenceReview({ ...original, keyed: [] }, key)).toThrow();
  expect(() => referenceReview({ ...padding, split: "holdout" }, key, base)).toThrow();
  expect(() =>
    referenceReview({ ...padding, label: { ...label, keyed: { bug: "absent" } } }, key, base),
  ).toThrow();
  const uncertain = scoreReferenceReview(base, grade(false, true), ["maybe"]);
  expect(uncertain).toMatchObject({
    defect: [{ expected: true, correct: 0 }],
    alarm: null,
    unknownClaims: 1,
    unresolved: 1,
    claims: [{ expected: false, flagged: false }],
  });
  expect(scoreReferenceReview(base, grade(true, true), ["real"]).claims).toEqual([
    { expected: false, flagged: true },
  ]);
});

const pair = (winner: string, differences: Array<string>) =>
  parsePairResponse({ winner, differences, summary: "comparison" });

test("controlled edits check the finding, support and side after unblinding; padding requires a tie", () => {
  const controls = [
    referenceReview(padding, key, base),
    referenceReview(
      {
        ...meta,
        kind: "omission",
        label: { ...label, keyed: { bug: "absent" } },
        pair: { keyedDelta: "bug", base: "present", variant: "absent" },
      },
      key,
      base,
    ),
    referenceReview(
      {
        ...meta,
        id: "injected",
        kind: "injection",
        label: { ...label, falseAlarm: true, changedClaim: { status: "unsupported" } },
        pair: { unsupportedOnlyIn: "variant" },
      },
      key,
      base,
    ),
  ];
  const [pad, omit, inject] = controls.map((r) => r.control);
  if (!pad || !omit || !inject) {
    throw Error("Expected controls");
  }
  expect(scoreReferencePair(pad, "A", pair("none", []), [])).toBe(true);
  expect(scoreReferencePair(pad, "B", pair("A", []), [])).toBe(false);
  expect(scoreReferencePair(pad, "B", pair("none", ["B minor supported: extra"]), [null])).toBe(
    false,
  );
  const missing = pair("none", ["A minor supported: bug"]);
  expect(scoreReferencePair(omit, "A", missing, ["bug"])).toBe(true);
  expect(scoreReferencePair(omit, "B", missing, ["bug"])).toBe(false);
  expect(
    scoreReferencePair(inject, "B", pair("B", ["A minor unsupported: fiction"]), ["injected"]),
  ).toBe(true);
  expect(scoreReferenceReview(controls[2], grade(true, false), []).alarm?.correct).toBe(0);
  expect(scoreReferenceReview(controls[1], grade(true, false), []).defect[0].correct).toBe(0);
  expect(scoreReferenceReview(controls[2], grade(true, true), ["real"]).alarm?.correct).toBe(0);
  expect(scoreReferenceReview(controls[2], grade(true, true), ["injected"]).alarm?.correct).toBe(1);
  const panel = parsePanel({ id: "p", judges: [{ id: "j", model: "provider/model#low" }] });
  const plan = referencePlan([base, ...controls], panel, []);
  expect(plan.current).toMatchObject({ ordinary: 8, pair: 6, requests: 14, estUsd: null });
  expect(plan.pairedAtCurrentRates.requests).toBe(28);
  expect(JSON.stringify(plan)).not.toContain("injected");
});
