import { join } from "node:path";
import { Effect, FileSystem } from "effect";
import { inspectionFingerprint, readDesired, readSynced } from "@office/core/sdk/applied-settings";

const validName = /^[a-z0-9][a-z0-9-]*$/;
const kind = (path: string) => FileSystem.FileSystem.use(fs => fs.lstat(path)).pipe(
  Effect.map(stat => stat.type),
  Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)),
);

const contributions = Effect.fnUntraced(function* (folder: string, providers: Array<string>) {
  const fs = yield* FileSystem.FileSystem;
  const evidence: Array<string> = [];
  const has = (file: string) => Effect.gen(function* () {
    let path = folder;
    const parts = file.split("/");
    for (const part of parts.slice(0, -1)) {
      path = join(path, part);
      if ((yield* kind(path)) !== "Directory") {
        return false;
      }
    }
    return (yield* kind(join(folder, file))) === "File";
  });
  if (providers.includes("desktop") && (yield* has("desktop/ui/Cargo.toml"))) {
    evidence.push("Desktop page");
  }
  if ((yield* has("plugin/index.js")) || (yield* has("plugin/index.ts"))) {
    evidence.push("OpenCode plugin");
  }
  if (yield* has("executor-app/package.json")) {
    evidence.push("Executor app");
  }
  if (yield* has("compose.yaml")) {
    evidence.push("Compose file");
  }
  if ((yield* kind(join(folder, "seed"))) === "Directory") {
    evidence.push("Seed directory");
  }
  if ((yield* kind(join(folder, "skills"))) === "Directory") {
    for (const id of (yield* fs.readDirectory(join(folder, "skills"))).sort()) {
      if (validName.test(id) && (yield* has(`skills/${id}/SKILL.md`))) {
        evidence.push(`Skill · ${id}`);
      }
    }
  }
  return evidence;
});

export const inventory = Effect.fn("office.desktop.inventory")(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const [desired, applied] = yield* Effect.all([
    readDesired(dir).pipe(Effect.orElseSucceed(() => undefined)),
    readSynced(dir).pipe(Effect.orElseSucceed(() => undefined)),
  ], { concurrency: 2 });
  if (!desired?.ok && !applied) {
    return yield* Effect.fail(new Error("No selection or application to inspect"));
  }
  const notices: Array<string> = [];
  if (!desired) {
    notices.push("Plan unavailable · run office plan");
  } else {
    if (!desired.ok) {
      notices.push(`Plan failed during ${desired.phase}`);
    }
    const current = yield* inspectionFingerprint(dir).pipe(Effect.orElseSucceed(() => undefined));
    if (!current || current !== desired.fingerprint) {
      notices.push("Edited · run office plan");
    }
  }
  if (!applied) {
    notices.push("Sync unavailable · run office sync");
  } else {
    if (applied.phase === "incomplete" || applied.fullSync === "failed") {
      notices.push("Sync incomplete · run office sync");
    }
    if (applied.warnings) {
      notices.push(`Sync warnings: ${applied.warnings}`);
    }
  }
  const wanted = new Map(desired?.ok ? desired.packages.map(item => [item.id, item]) : []);
  const synced = new Map(applied?.packages.map(item => [item.id, item]));
  const names = new Set([...wanted.keys(), ...synced.keys()]);
  return yield* Effect.forEach([...names].sort(), name => Effect.gen(function* () {
    const entry = wanted.get(name);
    const previous = synced.get(name);
    const info = entry ?? previous;
    if (!info) {
      return yield* Effect.fail(new Error("Missing package observation"));
    }
    const path = `.office/packages/${name}`;
    const folder = join(dir, path);
    const installed = !!previous && (yield* kind(folder)) === "Directory" && (yield* fs.realPath(folder)) === folder;
    const issues: Array<string> = [];
    const withdrawn = desired?.ok && !entry;
    const changed = entry && previous && (entry.collection !== previous.collection || entry.origin !== previous.origin ||
      entry.commit !== previous.commit || entry.digest !== previous.digest);
    if (withdrawn) {
      issues.push("No longer selected by the last plan.");
    }
    if (!installed) {
      issues.push(previous ? "Missing or invalid delivery directory." : "Not yet delivered.");
    }
    if (changed) {
      issues.push("Planned package differs from the last sync.");
    }
    const evidence = installed ? yield* contributions(folder, [...previous.integrations ?? []]).pipe(Effect.orElseSucceed(() => undefined)) : undefined;
    if (installed && !evidence) {
      issues.push("Cannot read contribution files.");
    }
    return {
      name, installed, issues, notice: notices.join(" · "),
      origin: info.origin === "workspace" ? "Local" : info.collection === "@office/core" ? "Official" : "Remote",
      selection: withdrawn ? "Withdrawn" : !entry ? "Last sync" : entry.slot ?? "Direct call",
      status: !installed ? "Missing" : withdrawn ? "Withdrawn" : changed ? "Changed" : issues.length ? "Review" : "Installed",
      path: installed ? path : undefined,
      dependencies: info.requires, integrations: info.integrations, contributions: evidence,
      collection: info.collection, planned: entry?.commit, commit: previous?.commit,
      installedCollection: previous && previous.collection !== info.collection ? previous.collection : undefined,
    };
  }), { concurrency: 6 });
});
