import { Context, Effect, Predicate } from "effect";
import { effectiveJobs } from "../packages/cron/effective.ts";
import { cron } from "../packages/cron/handles.ts";
import { inspectionFingerprint } from "./inspection.ts";
import type { InspectionPackage } from "./inspection.ts";
import { sha256 } from "./lib/hash.ts";
import { selectsPackage } from "./office.ts";
import { OfficeError } from "./office-error.ts";
import type { Installation } from "./project/receipt.ts";
import { fingerprint } from "./typed-publication/inputs.ts";
import { evaluateProject } from "./typed-gather.ts";

export const evaluateDesired = Effect.fn("desired.evaluate")(function* (dir: string, observe: boolean, setup?: { installDeps: boolean }, verified?: Installation) {
  const fingerprintBefore = yield* fingerprint(dir);
  const inspectionBefore = observe ? yield* inspectionFingerprint(dir) : undefined;
  const project = yield* evaluateProject(dir, setup, verified);
  return { ...project, fingerprintBefore, inspectionBefore };
});

export type DesiredProject = Effect.Success<ReturnType<typeof evaluateDesired>>;

/** One invocation's admitted project, including live callbacks; never serialized or reloaded. */
export class Desired extends Context.Service<Desired, DesiredProject>()("office/Desired") {}

const jobsFor = Effect.fnUntraced(function* ({ office, gather }: DesiredProject) {
  const settings = gather.packages.find(item => item.entry.name === "cron")?.settings;
  if (!settings) {
    return [];
  }
  const entries = gather.entries(cron.jobs);
  const declared = new Map(entries.map(({ owner, value }) => [`package.${owner}.${value.name}`, value.schedule]));
  const overrides = settings.overrides;
  const jobs = yield* effectiveJobs(office, entries, settings);

  return jobs.map(({ id, schedule, calendar }) => {
    const change = Predicate.isObject(overrides) ? overrides[id] : undefined;
    const original = declared.get(id);
    const row = { id, schedule, calendar, override: Predicate.isObject(change) && change.schedule !== undefined };
    return original === undefined ? row : { ...row, declared: original };
  });
});

export const desiredObservation = Effect.fn("desired.observation")(function* (project: DesiredProject) {
  const { selection, origins, office } = project;
  const packages = selection.packages.map(({ id, slot, metadata, settings }, index): InspectionPackage => {
    const { collection, revision, module } = origins[index];
    const integrations = Object.keys(metadata.integrations ?? {}).filter(provider => selectsPackage(office, provider));
    const source = revision ? { origin: "git" as const, commit: revision } : { origin: "workspace" as const };
    const row = {
      id, collection, ...source,
      requires: metadata.requires ?? [],
      integrations,
      digest: sha256(JSON.stringify([module, metadata, settings, integrations])),
    };
    return slot ? { ...row, slot } : row;
  });
  const jobs = yield* jobsFor(project);
  const current = yield* inspectionFingerprint(office.dir);
  if (project.inspectionBefore !== undefined && current !== project.inspectionBefore) {
    return yield* new OfficeError({ message: "Project inputs changed during evaluation; run the command again" });
  }
  return { ok: true as const, fingerprint: current, packages, jobs };
}, Effect.mapError(error => new OfficeError({ message: error.message })));
