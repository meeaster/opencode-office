import { Database } from "bun:sqlite";
import { homedir } from "node:os";
import { join } from "node:path";
import { Effect, FileSystem } from "effect";
import type { Maintenance } from "../../settings.ts";
import { allowed, category, parse, references } from "./model.ts";

const json = (data: unknown, status = 200) => Response.json(data, { status, headers: { "cache-control": "no-store" } });
const missing = () => json({ error: "Record unavailable in knowledge/." }, 404);
const digest = (path: string) => new Bun.CryptoHasher("sha256").update(path).digest("hex").slice(0, 20);

export function reviewFolder(dir: string) {
  return join(process.env.XDG_STATE_HOME || join(homedir(), ".local/state"), "knowledge-maintenance", digest(dir));
}

export const kind = Effect.fnUntraced(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.lstat(path).pipe(
    Effect.map(info => info.type),
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)),
  );
});

const reviews = Effect.fnUntraced(function* (dir: string, maintenance?: Maintenance) {
  const fs = yield* FileSystem.FileSystem;
  const folder = reviewFolder(yield* fs.realPath(dir));
  const file = join(folder, "review.sqlite");
  const settings = { enabled: maintenance?.enabled ?? false, schedule: maintenance?.schedule, timezone: maintenance?.timezone };
  const failed = () => json({ ...settings, error: "Cannot read review history on this machine." });
  if (!(yield* kind(file))) {
    return json({ ...settings, windows: [] });
  }
  if ((yield* fs.realPath(file)) !== file || (yield* kind(file)) !== "File") {
    return failed();
  }
  return yield* Effect.try(() => {
    using db = new Database(file, { readonly: true });
    const windows = db.query<{ start: number; finish: number; receipt: string | null }, []>(
      "SELECT start, finish, receipt FROM review ORDER BY finish DESC",
    ).all().map(({ start, finish, receipt }) => ({
      start: new Date(start).toISOString(), finish: new Date(finish).toISOString(), receipt,
    }));
    return json({ ...settings, windows });
  }).pipe(Effect.catch(() => Effect.succeed(failed())));
});

const inventory = Effect.fnUntraced(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const folders = [""];
  const files = new Set<string>();
  const errors: Array<string> = [];
  for (const folder of folders) {
    const entries = yield* fs.readDirectoryEntries(join(root, folder)).pipe(Effect.catch(() => {
      errors.push(folder || "knowledge/");
      return Effect.succeed([]);
    }));
    for (const { name, type } of entries) {
      if (name.startsWith(".")) {
        continue;
      }
      const path = join(folder, name);
      if (type === "Directory") {
        folders.push(path);
      } else if (type === "File" && allowed(path)) {
        files.add(path);
      }
    }
  }
  return { files, errors };
});

const library = Effect.fnUntraced(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const { files, errors } = yield* inventory(root);
  const read = (path: string) => Effect.gen(function* () {
    const file = join(root, path);
    if ((yield* fs.realPath(file)) !== file) {
      errors.push(path);
      return;
    }
    return yield* fs.readFileString(file);
  }).pipe(Effect.catch(() => {
    errors.push(path);
    return Effect.succeed(undefined);
  }));
  const documents = yield* Effect.forEach([...files].filter(path => category(path) !== "References"), path => Effect.gen(function* () {
    const content = yield* read(path);
    if (content === undefined) {
      return;
    }
    const { sections, links, ...doc } = parse(path, content, true);
    if (doc.type !== "Article") {
      return { ...doc, revision: digest(content), url: `/record?path=${encodeURIComponent(path)}` };
    }
    const refPath = doc.refPath ?? (doc.legacy ? undefined : path.replace(/^articles\//, "references/"));
    const source = refPath && files.has(refPath) ? yield* read(refPath) : undefined;
    const refs = refPath && source !== undefined ? references(refPath, source) : [];
    const issue = refPath && source === undefined ? `${files.has(refPath) ? "Cannot read" : "Missing"} ${refPath}` : undefined;
    return { ...doc, sections, links, refPath, refs, issue, missingReferences: refPath !== undefined && !files.has(refPath) };
  }), { concurrency: 6 });
  const items = documents.filter(doc => doc !== undefined).sort((a, b) => b.date.localeCompare(a.date) || a.path.localeCompare(b.path));
  const articles = items.filter(doc => "links" in doc);
  const incoming = new Map<string, Array<string>>();
  for (const doc of articles) {
    for (const path of new Set([...doc.links.filter(link => category(link) === "Article"), ...doc.refs.map(ref => ref.target)])) {
      if (path && files.has(path)) {
        const paths = incoming.get(path) ?? [];
        paths.push(doc.path);
        incoming.set(path, paths);
      }
    }
  }
  return json({ items: items.map(doc => ({ ...doc, incoming: incoming.get(doc.path) ?? [] })), errors: errors.sort() });
});

export const knowledgeApi = Effect.fn("knowledge.desktop")(function* (dir: string, method: string, path: string, query: URLSearchParams, maintenance?: Maintenance) {
  if (method !== "GET") {
    return json({ error: "Read only" }, 405);
  }
  if (path === "/review") {
    return yield* reviews(dir, maintenance).pipe(Effect.catch(() => Effect.succeed(json({ error: "Cannot read review history." }, 500))));
  }
  const fs = yield* FileSystem.FileSystem;
  const root = join(yield* fs.realPath(dir), "knowledge");
  if ((yield* kind(root)) !== "Directory") {
    return json({ error: "Cannot open knowledge/." }, 404);
  }
  if (path === "/library") {
    return yield* library(root);
  }
  const file = query.get("path");
  if (path !== "/record" || !file || !allowed(file) || !["Source", "Evidence"].includes(category(file))) {
    return missing();
  }
  let target = root;
  for (const part of file.split("/")) {
    target = join(target, part);
    if ((yield* kind(target)) !== (target === join(root, file) ? "File" : "Directory")) {
      return missing();
    }
  }
  const content = yield* fs.readFileString(target);
  return json({ path: file, revision: digest(content), sections: parse(file, content).sections });
}, effect => effect.pipe(Effect.catch(() => Effect.succeed(json({ error: "Cannot read knowledge/." }, 500)))));
