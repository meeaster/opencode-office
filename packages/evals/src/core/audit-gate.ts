import { fingerprint, id, InputError, object } from "./parse.ts";

export const retirementPolicy = { maxUsd: 3, perMonth: 1 } as const;
export const unavailable =
  "Evidence retirement blocked: the paired holdout gate mechanism is not available yet.";

function binding(value: unknown) {
  const b = object(value, "audit proposal before after threshold registeredAt");
  const before = fingerprint(b.before),
    after = fingerprint(b.after);
  if (
    before === after ||
    typeof b.threshold !== "number" ||
    !Number.isFinite(b.threshold) ||
    b.threshold <= 0 ||
    typeof b.registeredAt !== "number" ||
    !Number.isSafeInteger(b.registeredAt) ||
    b.registeredAt <= 0
  ) {
    throw new InputError("Invalid gate preregistration");
  }
  return {
    audit: id(b.audit),
    proposal: id(b.proposal),
    before,
    after,
    threshold: b.threshold,
    registeredAt: b.registeredAt,
  };
}

// Structural validation for the future paired runner. Shape alone never establishes provenance.
export function validateGate(value: unknown, expected: ReturnType<typeof binding>) {
  const g = object(value, "registration split run startedAt pairedGain result");
  const registration = binding(g.registration);
  if (
    JSON.stringify(registration) !== JSON.stringify(binding(expected)) ||
    g.split !== "holdout" ||
    typeof g.startedAt !== "number" ||
    !Number.isSafeInteger(g.startedAt) ||
    g.startedAt <= registration.registeredAt ||
    typeof g.pairedGain !== "number" ||
    !Number.isFinite(g.pairedGain) ||
    g.pairedGain < registration.threshold ||
    g.result !== "passed"
  ) {
    throw new InputError("Gate does not match the preregistered passing holdout comparison");
  }
  return {
    registration,
    run: id(g.run),
    split: g.split,
    startedAt: g.startedAt,
    pairedGain: g.pairedGain,
    result: g.result,
  } as const;
}
export type GateRecord = ReturnType<typeof validateGate>;
