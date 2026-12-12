// Every skill the declared sources offer, enabled or not, read without fetching anything.
import { isAbsolute, join, posix, relative, sep } from "node:path";
import { Effect, FileSystem } from "effect";
import type { Entries } from "@office/core/sdk";
import { redactUrl } from "@office/core/sdk/redact-url";
import { entryAt, exists, realPathOf } from "./files.ts";
import { checkoutFolder, short } from "./git.ts";
import { skills } from "./handles.ts";
import { skillId } from "./settings.ts";
import type { GitSource, ResolvedSettings } from "./settings.ts";

/** Where enabled skills are delivered, from the office root. */
export const linkFolder = ".agents/skills";

/**
 * One skill a source offers: its ID, the source for messages, its folder and the folder it must
 * stay inside (both office-relative), whether that is a Git checkout, and how it is delivered.
 */
export type Offer = { id: string; source: string; bundle: string; within: string; git: boolean; copy: boolean };

const portable = (path: string) => path.split(sep).join("/");

export function gitOffers(source: GitSource): Array<Offer> {
  const within = checkoutFolder(source.repo, source.ref);
  const label = `${redactUrl(source.repo)} at ${short(source.ref)}`;

  return source.skills.map(skill => ({ id: skill.name, source: label, bundle: posix.join(within, skill.path), within, git: true, copy: true }));
}

export const catalog = Effect.fn("skills.catalog")(function* (office: string, settings: ResolvedSettings, entries: Entries, toolPostinstallFailed?: (owner: string) => boolean) {
  const fs = yield* FileSystem.FileSystem;
  const offers: Array<Offer> = [];
  const notes: Array<string> = [];
  const unavailable: Array<string> = [];
  const problems: Array<string> = [];

  const fromFolder = Effect.fnUntraced(function* (folder: string, source: string, copy: boolean) {
    const dir = join(office, folder);

    for (const name of (yield* fs.readDirectory(dir)).sort()) {
      if (!(yield* exists(join(dir, name, "SKILL.md")))) {
        continue;
      }

      if (skillId.test(name)) {
        offers.push({ id: name, source, bundle: posix.join(folder, name), within: folder, git: false, copy });
      } else {
        notes.push(`${posix.join(folder, name)} isn't offered: a skill ID is lowercase letters and digits, joined by single dashes`);
      }
    }
  });

  for (const { owner, root, value } of entries(skills)) {
    const source = `package ${owner}`;

    if (value.folder !== undefined) {
      const { folder } = value;
      const label = `folder ${folder} (${source})`;
      const dir = join(office, folder);

      if (toolPostinstallFailed?.(owner)) {
        unavailable.push(`${label} had a failed postinstall`);
        continue;
      }

      const info = yield* entryAt(dir);

      if (info === undefined) {
        unavailable.push(`missing ${label}`);
      } else if (info.type !== "Directory" || (yield* fs.realPath(dir)) !== join(yield* fs.realPath(office), folder)) {
        problems.push(`${label} must be a real folder inside the office, without symlinks`);
      } else {
        yield* fromFolder(folder, label, true);
      }
      continue;
    }

    const within = portable(relative(office, root));

    offers.push({ id: posix.basename(value.directory), source, bundle: posix.join(within, value.directory), within, git: false, copy: within.startsWith(".office/packages/") });
  }

  for (const source of settings.sources) {
    if ("repo" in source) {
      offers.push(...gitOffers(source));
      continue;
    }

    if ((yield* entryAt(join(office, source.folder), true))?.type !== "Directory") {
      notes.push(`folder ${source.folder} isn't there, so it offers no skills`);
      continue;
    }

    yield* fromFolder(source.folder, `folder ${source.folder}`, false);
  }

  return { offers, notes, unavailable, problems };
});

/** The link text for an offer, from `.agents/skills/`: relative, so it resolves wherever the office is. */
export function linkTarget(offer: Offer): string {
  return posix.relative(linkFolder, offer.bundle);
}

/** Whether `path` is strictly inside `folder`, both real paths. */
function inside(folder: string, path: string): boolean {
  const rest = relative(folder, path);

  return rest !== "" && rest !== ".." && !rest.startsWith(`..${sep}`) && !isAbsolute(rest);
}

/**
 * What is wrong with an offer's folder on disk, followed to where it really is: a Git checkout
 * that isn't there, a folder that isn't inside its source, or a SKILL.md that isn't a regular file
 * inside that folder.
 */
export const bundleProblem = Effect.fn("skills.bundleProblem")(function* (office: string, offer: Offer) {
  const fs = yield* FileSystem.FileSystem;
  const label = `skill ${offer.id} from ${offer.source}`;
  const shown = offer.git ? posix.relative(offer.within, offer.bundle) : offer.bundle;
  const within = yield* realPathOf(join(office, offer.within));

  if (offer.git && within === undefined) {
    return `${label}: its checkout ${offer.within} isn't there; office sync fetches it`;
  }
  const bundle = yield* realPathOf(join(office, offer.bundle));
  const marker = yield* realPathOf(join(office, offer.bundle, "SKILL.md"));

  if (bundle === undefined || marker === undefined || (yield* fs.stat(marker)).type !== "File") {
    return `${label}: ${shown} has no SKILL.md file${offer.git ? " at that commit" : ""}`;
  }

  if (within === undefined || !inside(within, bundle) || !inside(bundle, marker)) {
    return `${label}: ${shown} leads outside its source`;
  }

  return undefined;
});

/**
 * The enabled offers by ID, and every problem that stops delivery: an ID two sources offer, and an
 * enabled ID no source offers. While a package's offered folder is unavailable, any unoffered
 * ID may come from it, so it is deferred rather than a problem.
 */
export function selection(settings: ResolvedSettings, offers: ReadonlyArray<Offer>, deferring: boolean) {
  const byId = Map.groupBy(offers, offer => offer.id);
  const problems: Array<string> = [];

  for (const [id, same] of byId) {
    if (same.length > 1) {
      problems.push(`skill ${id} is offered by more than one source: ${same.map(offer => offer.source).join(" and ")}`);
    }
  }

  const enabled = new Map<string, Offer>();
  const deferred: Array<string> = [];

  for (const id of settings.enabled) {
    const offer = byId.get(id)?.[0];

    if (offer !== undefined) {
      enabled.set(id, offer);
    } else if (deferring) {
      deferred.push(id);
    } else {
      problems.push(`skill ${id} is enabled, but no source offers it`);
    }
  }

  return { enabled, problems, deferred };
}
