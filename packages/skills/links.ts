import { dirname, join, relative, sep } from "node:path";
import { Effect, FileSystem, Result, Schema } from "effect";
import { PackageError } from "@office/sdk";
import type { Problem } from "@office/sdk";
import { planCopy, stagingFolder } from "@office/sdk/copy-tree";
import type { CopyPlan } from "@office/sdk/copy-tree";
import { linkFolder } from "./catalog.ts";
import { entryAt, linkAt } from "./files.ts";
import { stateFolder } from "./git.ts";
import { skillId } from "./settings.ts";

export const receiptFile = `${stateFolder}/links.json`;

export type Receipt = { links: Map<string, string>; copies: Set<string> };

const skillPath = (path: string) => path.startsWith(`${linkFolder}/`) && skillId.test(path.slice(linkFolder.length + 1));

const SkillPath = Schema.String.check(Schema.makeFilter(skillPath));

// A record drops a key its key schema refuses, so the struct's check reads the links' keys.
const ReceiptJson = Schema.fromJsonString(Schema.Struct({
  links: Schema.Record(Schema.String, Schema.String),
  copies: Schema.optionalKey(Schema.Array(SkillPath)),
}).check(Schema.makeFilter(({ links, copies = [] }) => Object.keys(links).every(skillPath) && copies.every(copy => !Object.hasOwn(links, copy)))));

const receiptPath = Effect.fnUntraced(function* (office: string) {
  for (const parent of [".office", stateFolder]) {
    const info = yield* entryAt(join(office, parent));

    if (info && info.type !== "Directory") {
      return yield* new PackageError({ message: `cannot use ${receiptFile}: ${parent} isn't a real folder` });
    }
  }

  return join(office, receiptFile);
});

export const readReceipt = Effect.fn("skills.readReceipt")(function* (office: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* receiptPath(office);
  const info = yield* entryAt(path);
  const aside = "move it aside, and the deliveries it recorded count as the owner's";

  if (info === undefined) {
    return { links: new Map(), copies: new Set() } satisfies Receipt;
  }

  if (info.type !== "File") {
    return yield* new PackageError({ message: `${receiptFile} isn't a file; ${aside}` });
  }
  const text = yield* fs.readFileString(path).pipe(Effect.mapError(error => new PackageError({ message: `${receiptFile} can't be read (${error.message}); ${aside}` })));
  const { links, copies = [] } = yield* Schema.decodeUnknownEffect(ReceiptJson)(text).pipe(
    Effect.mapError(() => new PackageError({ message: `${receiptFile} isn't a record of skill links and copies in ${linkFolder}/; ${aside}` })),
  );

  return { links: new Map(Object.entries(links)), copies: new Set(copies) } satisfies Receipt;
});

/** The recorded links that are no longer what the package placed: gone, or changed since, so the owner's. */
export const lostLinks = Effect.fn("skills.lostLinks")(function* (office: string, receipt: Receipt) {
  const lost: Array<string> = [];

  for (const [path, target] of receipt.links) {
    if ((yield* linkAt(join(office, path))) !== target) {
      lost.push(path);
    }
  }

  return lost;
});

export function ownedPaths(receipt: Receipt): Array<string> {
  return [...receipt.links.keys(), ...receipt.copies];
}

/** Writes the receipt whole, through a file staged beside it and a rename. */
const writeReceipt = Effect.fnUntraced(function* (office: string, receipt: Receipt) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* receiptPath(office);
  const links = Object.fromEntries([...receipt.links].sort(([a], [b]) => a.localeCompare(b)));
  const copies = [...receipt.copies].sort();

  yield* fs.makeDirectory(dirname(path), { recursive: true });
  yield* Effect.scoped(Effect.gen(function* () {
    const temporary = join(yield* fs.makeTempDirectoryScoped({ directory: dirname(path), prefix: "links-" }), "links.json");

    yield* fs.writeFileString(temporary, `${JSON.stringify(copies.length ? { links, copies } : { links }, null, 2)}\n`, { flag: "wx" });
    yield* fs.rename(temporary, path);
  }));
});

export type Delivery =
  | { kind: "link"; target: string; label: string }
  | { kind: "copy"; source: string; label: string };

type Change =
  | { kind: "link"; path: string; target: string; label: string }
  | { kind: "relink"; path: string; from: string; target: string; label: string }
  | { kind: "unlink"; path: string; from: string }
  | { kind: "copy"; path: string; from?: string; plan: CopyPlan; label: string }
  | { kind: "remove copy"; path: string }
  | { kind: "release"; path: string; why: string };


export const planDelivery = Effect.fn("skills.planDelivery")(function* (office: string, wanted: ReadonlyMap<string, Delivery>, receipt: Receipt, deferred: ReadonlySet<string> = new Set()) {
  const changes: Array<Change> = [];
  const problems: Array<string> = [];

  for (const folder of [dirname(linkFolder), linkFolder]) {
    const info = yield* entryAt(join(office, folder));

    if (info !== undefined && info.type !== "Directory") {
      problems.push(`${folder} isn't a folder of the office (it is a link or a file), so no skill is delivered through it`);
    }
  }

  if (problems.length) {
    return { changes, problems };
  }

  for (const [path, delivery] of wanted) {
    const current = yield* linkAt(join(office, path));
    const recorded = receipt.links.get(path);
    const copied = receipt.copies.has(path);

    if (!copied && current !== undefined && (recorded === undefined || current !== recorded)) {
      problems.push(`${path} is already there and isn't a delivery this package recorded; move it aside or disable that skill`);
      continue;
    }

    const { label } = delivery;

    if (delivery.kind === "copy") {
      const plan = yield* Effect.result(planCopy(delivery.source, join(office, path), new Set(["SKILL.md"])));

      if (Result.isFailure(plan)) {
        problems.push(`${path}: ${plan.failure.message}`);
      } else if (plan.success.differences.length || !copied) {
        changes.push({ kind: "copy", path, from: current === recorded ? recorded : undefined, plan: plan.success, label });
      }

      continue;
    }

    const { target } = delivery;

    if (copied) {
      changes.push({ kind: "remove copy", path });
    }

    if (copied || current === undefined) {
      changes.push({ kind: "link", path, target, label });
    } else if (recorded !== undefined && current === recorded && current !== target) {
      changes.push({ kind: "relink", path, from: recorded, target, label });
    }
  }

  for (const [path, recorded] of receipt.links) {
    if (wanted.has(path)) {
      continue;
    }
    const current = yield* linkAt(join(office, path));

    if (current === undefined) {
      changes.push({ kind: "release", path, why: "it is gone" });
    } else if (current === recorded) {
      changes.push({ kind: "unlink", path, from: recorded });
    } else {
      changes.push({ kind: "release", path, why: "it changed since this package linked it, so it is the owner's" });
    }
  }

  for (const path of receipt.copies) {
    if (!wanted.has(path) && !deferred.has(path)) {
      changes.push({ kind: "remove copy", path });
    }
  }

  return { changes, problems };
});

/** Places a link through a staged one renamed into place, so a replaced link is never missing. */
const place = Effect.fnUntraced(function* (office: string, path: string, target: string) {
  const fs = yield* FileSystem.FileSystem;

  yield* fs.makeDirectory(join(office, stateFolder), { recursive: true });
  yield* fs.makeDirectory(dirname(join(office, path)), { recursive: true });
  yield* Effect.scoped(Effect.gen(function* () {
    const staged = join(yield* fs.makeTempDirectoryScoped({ directory: join(office, stateFolder), prefix: "link-" }), "link");

    yield* fs.symlink(target, staged);
    yield* fs.rename(staged, join(office, path));
  }));
});

/** Checks each folder from the office down to `path` is a real one, making missing ones with `create`. */
const realFolders = Effect.fnUntraced(function* (office: string, path: string, create = false) {
  const fs = yield* FileSystem.FileSystem;
  let folder = office;

  for (const part of relative(office, path).split(sep)) {
    if (!part) {
      continue;
    }
    folder = join(folder, part);
    const info = yield* entryAt(folder);

    if (info?.type === "Directory") {
      continue;
    }

    if (!info && create) {
      yield* fs.makeDirectory(folder);
    } else {
      return yield* new PackageError({ message: `cannot deliver copy through ${folder}: expected a real folder` });
    }
  }
});

type Exclude = (path: string) => Effect.Effect<ReadonlyArray<string>, PackageError>;

/** Excludes a copy's future folder before it is claimed, checking its ignore rules even when it replaces a link. */
const excludeCopy = Effect.fnUntraced(function* (office: string, path: string, exclude: Exclude) {
  const fs = yield* FileSystem.FileSystem;
  const target = join(office, path);
  const folder = `${path}/`;

  if ((yield* entryAt(target))?.type !== "SymbolicLink") {
    return yield* exclude(folder);
  }

  // Git cannot check a directory path through an existing link. Keep the link itself for rollback.
  const lines = [...(yield* exclude(path))];
  const staging = join(office, stagingFolder);

  yield* realFolders(office, staging, true);
  yield* realFolders(office, dirname(target));
  const aside = yield* fs.makeTempDirectory({ directory: staging, prefix: "link-" });
  const previous = join(aside, "link");

  yield* fs.rename(target, previous);
  lines.push(...yield* exclude(folder).pipe(Effect.catch(error => Effect.gen(function* () {
    yield* realFolders(office, dirname(target));

    if ((yield* entryAt(target)) !== undefined) {
      return yield* new PackageError({ message: `${path} appeared during sync; the previous link is at ${previous}` });
    }
    yield* fs.rename(previous, target);
    yield* fs.remove(aside, { recursive: true });

    return yield* error;
  }))));
  yield* fs.remove(aside, { recursive: true });

  return lines;
});

export const applyDelivery = Effect.fn("skills.applyDelivery")(function* (office: string, changes: ReadonlyArray<Change>, receipt: Receipt, exclude: Exclude, excludeLinks = false) {
  const fs = yield* FileSystem.FileSystem;
  const held = { links: new Map(receipt.links), copies: new Set(receipt.copies) };
  const lines: Array<string> = [];

  for (const change of changes) {
    const { path } = change;
    const changed = (what: string) => new PackageError({ message: `${path} ${what} during sync; left as it is` });

    // Checked again just before: an edit since the plan is the owner's.
    if (change.kind === "link") {
      if ((yield* linkAt(join(office, path))) !== undefined) {
        return yield* changed("appeared");
      }

      if (excludeLinks) {
        lines.push(...yield* exclude(path));
      }
      yield* place(office, path, change.target);
      held.links.set(path, change.target);
      lines.push(`linked ${path} (${change.label})`);
    } else if (change.kind === "relink") {
      if ((yield* linkAt(join(office, path))) !== change.from) {
        return yield* changed("changed");
      }
      yield* place(office, path, change.target);
      held.links.set(path, change.target);
      lines.push(`relinked ${path} (${change.label})`);
    } else if (change.kind === "unlink") {
      if ((yield* linkAt(join(office, path))) !== change.from) {
        return yield* changed("changed");
      }
      yield* fs.remove(join(office, path));
      held.links.delete(path);
      lines.push(`unlinked ${path}`);
    } else if (change.kind === "copy") {
      const recorded = held.copies.has(path);

      if (!recorded && (yield* linkAt(join(office, path))) !== change.from) {
        return yield* changed("changed");
      }
      lines.push(...yield* excludeCopy(office, path, exclude));

      if (!recorded) {
        held.links.delete(path);
        held.copies.add(path);
        yield* writeReceipt(office, held);
      }

      yield* change.plan.write(office);
      lines.push(`copied skill ${path} (${change.label})`);
      continue;
    } else if (change.kind === "remove copy") {
      yield* fs.remove(join(office, path), { recursive: true, force: true });
      held.copies.delete(path);
      lines.push(`removed skill copy ${path}`);
    } else {
      held.links.delete(path);
      lines.push(`stopped managing ${path}: ${change.why}`);
    }

    yield* writeReceipt(office, held);
  }

  return lines;
});

export function deliveryProblems(changes: ReadonlyArray<Change>): Array<Problem> {
  return changes.map((change): Problem => {
    const path = change.path;

    switch (change.kind) {
      case "link": return { level: "failed", message: `${path} isn't linked (office sync links it)` };
      case "relink": return { level: "failed", message: `${path} links to ${change.from}, not ${change.target} (office sync relinks it)` };
      case "copy": return { level: "failed", message: `${path} differs from its skill source (${change.plan.differences.map(file => join(path, file)).join(", ")}); office sync copies it` };
      case "remove copy":
      case "unlink": return { level: "failed", message: `${path} should no longer be ${change.kind === "unlink" ? "linked" : "a copy"} (office sync reconciles it)` };
      // Narrowed to "release": a new kind without `why` fails to type here.
      default: return { level: "warning", message: `${path}: ${change.why}; office sync stops managing it` };
    }
  });
}

/** Whether a copy's exclusion is its link (while one is still there) or its folder. */
export const copyExcludePath = Effect.fn("skills.copyExcludePath")(function* (office: string, path: string) {
  return typeof (yield* linkAt(join(office, path))) === "string" ? path : `${path}/`;
});
