import { pricingContext } from "./pricing.ts";
import { priceLegacyTrial } from "../core/metrics.ts";
import { gradeKey } from "../core/blind.ts";
import {
  yaml,
  unique,
  parsePanel,
  id,
  parseSpec,
  parseTrial,
  parseChecks,
  parseGrade,
} from "../core/parse.ts";
import {
  existsSync,
  statSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { join, dirname } from "node:path";
import { trialKey } from "../core/matrix.ts";
import type { Id, RunSpec, Trial, Check, GradeRecord } from "../core/types.ts";
export function files(folder: string, ext: string) {
  return existsSync(folder)
    ? readdirSync(folder, { withFileTypes: true })
        .flatMap((e) => (e.isFile() && e.name.endsWith(ext) ? [e.name] : []))
        .sort()
    : [];
}
export function definitions<T extends { id: Id }>(folder: string, parse: (value: unknown) => T) {
  return unique(
    files(folder, ".yaml").map((f) => yaml(readFileSync(join(folder, f), "utf8"), parse)),
    (v) => v.id,
  );
}
function atomic(path: string, data: string) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${crypto.randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, data, { mode: 0o600, flag: "wx" });
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}
function specPath(root: string, run: string) {
  return join(root, "runs", run, "run.json");
}
export function listRuns(root: string): Array<Id> {
  const dir = join(root, "runs");
  if (!existsSync(dir)) {
    return [];
  }
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(specPath(root, entry.name)))
    .map((entry) => id(entry.name))
    .sort();
}
export function store(root: string, run: Id) {
  const dir = join(root, "runs", run);
  const spec = specPath(root, run);
  function save(path: string, data: unknown) {
    atomic(join(dir, path + ".json"), JSON.stringify(data, null, 2));
  }
  function records<T>(name: string, parse: (v: unknown) => T): Array<T> {
    const folder = join(dir, name);
    return existsSync(folder)
      ? readdirSync(folder)
          .filter((f) => f.endsWith(".json"))
          .sort()
          .map((f) => {
            const path = join(folder, f);
            const value = parse(JSON.parse(readFileSync(path, "utf8")));
            if (
              name !== "checks" &&
              value &&
              typeof value === "object" &&
              !("createdAt" in value && value.createdAt !== undefined)
            ) {
              return { ...value, createdAt: Math.trunc(statSync(path).mtimeMs) };
            }
            return value;
          })
      : [];
  }
  return {
    create(value: RunSpec) {
      mkdirSync(dirname(dir), { recursive: true, mode: 0o700 });
      mkdirSync(dir, { mode: 0o700 });
      save("run", value);
    },
    spec: (): RunSpec => parseSpec(JSON.parse(readFileSync(spec, "utf8"))),
    saveTrial(t: Trial, checks: Array<Check>) {
      const key = trialKey(t);
      save(`checks/${key}`, checks);
      // The trial is the commit marker, so an interrupted check is retried.
      save(`trials/${key}`, { ...t, createdAt: t.createdAt ?? Date.now() });
    },
    trials: () => records("trials", parseTrial),
    checks: () => records("checks", parseChecks).flat(),
    saveGrade(g: GradeRecord) {
      // Replace the quota marker atomically when the owner resumes the same vote.
      const key = new Bun.CryptoHasher("sha256").update(gradeKey(g)).digest("hex");
      const path = join(dir, "grades", key + ".json");
      const repeat =
        existsSync(path) &&
        parseGrade(JSON.parse(readFileSync(path, "utf8"))).status !== "quota_exhausted";
      save("grades/" + key + (repeat ? "-" + crypto.randomUUID() : ""), {
        ...g,
        createdAt: g.createdAt ?? Date.now(),
      });
    },
    grades: () => records("grades", parseGrade),
    artifact(key: string, kind: "output" | "diff", body: string) {
      const path = join("artifacts", key + "." + kind);
      atomic(join(dir, path), body);
      return path;
    },
    path: (relative: string) => join(dir, relative),
    promote(format: "md" | "json", body: string) {
      atomic(join(root, "reports", `${run}.${format}`), body);
    },
  };
}
export type Store = ReturnType<typeof store>;

export function loadRuns(root: string, runIds: ReadonlyArray<Id>, suite?: Id) {
  const panels = definitions(join(root, "panels"), parsePanel);
  let context: ReturnType<typeof pricingContext> | undefined;
  return runIds.flatMap((runId) => {
    const storage = store(root, runId);
    const spec = storage.spec();
    if (suite && spec.suite !== suite) {
      return [];
    }
    return [
      {
        runId,
        panels,
        spec,
        trials: storage.trials().map((t) => {
          if (t.outcome.status !== "completed" || t.outcome.metrics.byModel) {
            return t;
          }
          const model = spec.variants.find((v) => v.id === t.variantId)?.model;
          if (!model) {
            return t;
          }
          context ??= pricingContext();
          return priceLegacyTrial(t, model, context.pricing, context.subscriptions);
        }),
        checks: storage.checks(),
        grades: storage.grades(),
      },
    ];
  });
}
