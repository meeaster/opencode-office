import { dirname, join } from "node:path";
import { Console, Effect, FileSystem, Schema } from "effect";
import { PackageError } from "@office/core/sdk";
import { planCopy } from "@office/core/sdk/copy-tree";
import { redactUrl } from "@office/core/sdk/redact-url";
import { bundleProblem, gitOffers } from "./catalog.ts";
import { entryAt } from "./files.ts";
import { comparison, ensureCheckout, repository, resolveTrack, short, stateFolder } from "./git.ts";
import { Pin, skillId } from "./settings.ts";
import type { ResolvedSettings, SkillSettings, TrackedSource } from "./settings.ts";

const Lock = Schema.fromJsonString(Schema.Record(Schema.String, Pin).check(Schema.makeFilter(pins => Object.keys(pins).every(id => skillId.test(id)))));
type Pins = Map<string, typeof Pin.Type>;

const lock = "skills.lock";
const synced = `${stateFolder}/synced.json`;

const readPins = Effect.fnUntraced(function* (office: string, file: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = join(office, file);
  const info = yield* entryAt(path);

  if (!info) {
    return new Map<string, typeof Pin.Type>();
  }
  if (info.type !== "File") {
    return yield* new PackageError({ message: `${file} must be a regular file` });
  }
  const pins = yield* Schema.decodeUnknownEffect(Lock)(yield* fs.readFileString(path), { onExcessProperty: "error" }).pipe(
    Effect.mapError(() => new PackageError({ message: `invalid ${file}: expected source IDs with repo, track and full 40-character commit SHA` })),
  );

  return new Map(Object.entries(pins));
});

const writePins = Effect.fnUntraced(function* (office: string, file: string, pins: Pins) {
  const fs = yield* FileSystem.FileSystem;
  const path = join(office, file);
  const sorted = Object.fromEntries([...pins].sort(([a], [b]) => a.localeCompare(b)));

  yield* fs.makeDirectory(dirname(path), { recursive: true });
  yield* Effect.scoped(Effect.gen(function* () {
    const temporary = join(yield* fs.makeTempDirectoryScoped({ directory: dirname(path), prefix: "skills-" }), "pins.json");

    yield* fs.writeFileString(temporary, `${JSON.stringify(sorted, null, 2)}\n`, { flag: "wx" });
    yield* fs.rename(temporary, path);
  }));
});

export const restore = Effect.fn("skills.restore")(function* (office: string, settings: SkillSettings) {
  const pins = yield* readPins(office, lock);
  const active: Pins = new Map();
  const sources: Array<ResolvedSettings["sources"][number]> = [];
  const pending: Array<TrackedSource> = [];

  for (const source of settings.sources) {
    if (!("id" in source)) {
      sources.push(source);
      continue;
    }
    const pin = pins.get(source.id);

    if (!pin || pin.repo !== source.repo || pin.track !== source.track) {
      pending.push(source);
      continue;
    }
    active.set(source.id, pin);
    sources.push({ repo: source.repo, skills: source.skills, ref: pin.commit });
  }

  return { active, pending, settings: { sources, enabled: settings.enabled } };
});

export function readiness(pending: ReadonlyArray<TrackedSource>) {
  return pending.length ? `${lock} has no matching pin for ${pending.map(source => source.id).join(", ")}; run office skills update` : undefined;
}

export const syncedProblem = Effect.fn("skills.syncedProblem")(function* (office: string, active: Pins) {
  const previous = yield* readPins(office, synced);

  if (previous.size === active.size && [...active].every(([id, pin]) => {
    const old = previous.get(id);

    return old?.repo === pin.repo && old.track === pin.track && old.commit === pin.commit;
  })) {
    return;
  }
  return `${lock} pins have changed; run office sync`;
});

export const recordSynced = Effect.fn("skills.recordSynced")(function* (office: string, active: Pins) {
  if (yield* syncedProblem(office, active)) {
    yield* writePins(office, synced, active);
  }
});

const candidate = Effect.fnUntraced(function* (office: string, source: TrackedSource) {
  const { repo, track, skills } = source;
  const found = yield* resolveTrack(repository(office, repo), track);

  yield* ensureCheckout(office, repo, found.commit);
  const fs = yield* FileSystem.FileSystem;
  const vacant = yield* fs.makeTempDirectoryScoped({ directory: join(office, stateFolder), prefix: "validate-" });

  for (const offer of gitOffers({ repo, ref: found.commit, skills })) {
    const problem = yield* bundleProblem(office, offer);

    if (problem) {
      return yield* new PackageError({ message: problem });
    }
    // Check the tree's copy rules independently of the current delivery and its ownership.
    yield* planCopy(join(office, offer.bundle), vacant);
  }

  return found;
});

export const update = Effect.fn("skills.update")(function* (office: string, settings: SkillSettings) {
  const pins = yield* readPins(office, lock);
  const orphaned = new Set(pins.keys());

  for (const source of settings.sources) {
    if (!("id" in source)) {
      continue;
    }
    const { id, repo, track } = source;
    const old = pins.get(id);
    const label = `${id} (${redactUrl(repo)})`;
    const { commit, via } = yield* Effect.scoped(candidate(office, source)).pipe(
      Effect.mapError(error => new PackageError({ message: `${id}: ${error.message}; ${old ? `pin left at ${short(old.commit)}` : "not pinned"}` })),
    );

    orphaned.delete(id);
    if (old?.repo === repo && old.track === track && old.commit === commit) {
      yield* Console.log(`${label}: already at ${short(commit)} (${via})`);
      continue;
    }

    pins.set(id, { repo, track, commit });
    yield* writePins(office, lock, pins);
    const compare = old?.repo === repo && old.commit !== commit ? comparison(repo, old.commit, commit) : undefined;
    const names = source.skills.map(skill => skill.name).join(", ");

    yield* Console.log(`${label}: pinned ${old ? `${short(old.commit)} → ` : ""}${commit} (${via}); skills ${names}${compare ? `; changes: ${compare}` : ""}`);
  }

  if (orphaned.size) {
    for (const id of orphaned) {
      pins.delete(id);
    }
    yield* writePins(office, lock, pins);
    yield* Console.log(`${lock}: removed ${[...orphaned].join(", ")}`);
  }
});
