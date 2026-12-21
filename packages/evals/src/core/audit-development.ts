type Observation = {
  passes: number;
  misses: number;
  proseOnly: number;
  pending: number;
  n: number;
};

export type DevelopmentBaseline = {
  eval: string;
  judges: ReadonlyArray<{ model: string | null }>;
  controls: ReadonlyArray<{ label: string; observations: ReadonlyArray<Observation> }>;
};

const checkTypes = new Set([
  "False claim",
  "Pair: missing bug",
  "Pair: false claim",
  "Clean review",
  "Padding ignored",
]);

function unavailable(limitation: string) {
  return { checks: [], draws: null, distinctControls: null, limitation };
}

function developmentChecks(baseline: DevelopmentBaseline, model: string) {
  const columns = baseline.judges.flatMap((j, i) => (j.model === model ? [i] : []));
  if (columns.length !== 1) {
    return unavailable("No unique verified development baseline for this judge and effort.");
  }
  const checks: Array<Observation & { label: string }> = [];
  for (const { label, observations } of baseline.controls) {
    if (!checkTypes.has(label)) {
      continue;
    }
    const observation = observations[columns[0]];
    if (
      !observation ||
      observations.length !== baseline.judges.length ||
      checks.some((c) => c.label === label)
    ) {
      return unavailable("Incomplete development baseline.");
    }
    const { passes, misses, proseOnly, pending, n } = observation;
    if (
      ![passes, misses, proseOnly, pending, n].every((v) => Number.isSafeInteger(v) && v >= 0) ||
      passes + misses + proseOnly + pending !== n
    ) {
      return unavailable("Inconsistent development counts.");
    }
    if (n > 0) {
      checks.push({ label, passes, misses, proseOnly, pending, n });
    }
  }
  if (!checks.length) {
    return unavailable("No verified development checks for this judge.");
  }
  return {
    checks,
    draws: checks.reduce((sum, check) => sum + check.n, 0),
    distinctControls: null,
    limitation: "Draws can repeat a control. The public baseline does not count distinct controls.",
  };
}

export function auditDevelopment(
  load: (() => DevelopmentBaseline | null) | undefined,
  evalId: string | undefined,
  runs: string | undefined,
) {
  if (runs !== undefined) {
    return () => unavailable("Development checks are separate from the selected runs.");
  }
  try {
    const baseline = load?.() ?? null;
    if (!baseline || (evalId !== undefined && baseline.eval !== evalId)) {
      return () => unavailable("No verified development baseline for this experiment.");
    }
    return (model: string) => developmentChecks(baseline, model);
  } catch {
    return () => unavailable("The development baseline could not be verified.");
  }
}
