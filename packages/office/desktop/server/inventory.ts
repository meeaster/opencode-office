import { join, relative } from "node:path";
import { Effect, FileSystem, Schema } from "effect";

// The loader's required selection isn't part of the SDK. A parity test guards this list.
export const core = ["tools", "mise-integration", "opencode", "office", "references", "seeds", "cron", "secrets"];
const validName = /^[a-z0-9][a-z0-9-]*$/;
const Name = Schema.String.check(Schema.isPattern(validName));
const optional = Schema.optionalKey(Schema.String);
const Entry = Schema.Struct({ name: Name, repo: optional, path: optional, ref: optional, track: optional });
const Selection = Schema.Array(Entry).check(Schema.makeFilter(entries =>
  new Set(entries.map(entry => entry.name)).size === entries.length &&
  entries.every(entry => entry.repo === undefined
    ? entry.ref === undefined && entry.path === undefined && entry.track === undefined
    : entry.ref !== undefined && entry.path !== undefined),
));
const Config = Schema.Struct({ packages: Schema.optionalKey(Selection) });
const Remote = Schema.Struct({
  repo: Schema.String, path: Schema.String, ref: Schema.String,
  commit: Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/i)),
});
const Receipt = Schema.Union([Remote, Schema.Struct({ office: Schema.String, commit: Schema.String })]);
const Lock = Schema.Struct({ packages: Schema.optionalKey(Schema.Record(Name, Remote)) });
const Provider = Schema.String.check(Schema.isPattern(/^@office\/[a-z0-9][a-z0-9-]*$/));
const Manifest = Schema.Struct({
  name: Provider, description: optional, version: optional,
  office: Schema.Struct({
    definition: Schema.String,
    dependencies: Schema.optionalKey(Schema.Array(Provider)),
    integrations: Schema.optionalKey(Schema.Record(Provider, Schema.String)),
  }),
});

const kind = (path: string) => FileSystem.FileSystem.use(fs => fs.lstat(path)).pipe(
  Effect.map(stat => stat.type),
  Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)),
);

export const publication = Effect.fnUntraced(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const links = join(dir, ".office/node_modules/@office");
  if ((yield* fs.realPath(links)) !== links) {
    return yield* Effect.fail(new Error("Unexpected package link directory"));
  }
  const names = (yield* fs.readDirectory(links)).filter(name => validName.test(name) && name !== "sdk");
  const entries = yield* Effect.forEach(names, name => Effect.gen(function* () {
    const link = join(links, name);
    const target = yield* fs.readLink(link).pipe(Effect.orElseSucceed(() => undefined));
    const path = [`packages/${name}`, `.office/packages/${name}`].find(p => {
      const folder = join(dir, p);
      return target === relative(links, folder) || target === folder;
    });
    const folder = path && join(dir, path);
    const available = folder && (yield* kind(folder)) === "Directory" && (yield* fs.realPath(folder)) === folder;
    return [name, available ? path : undefined] as const;
  }), { concurrency: 6 });
  return { links, paths: new Map(entries) };
});

function document<S extends Schema.ConstraintDecoder<unknown>>(path: string, schema: S) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    if ((yield* kind(path)) !== "File") {
      return yield* Effect.fail(new Error("Unavailable package metadata"));
    }
    const text = yield* fs.readFileString(path);
    const decode = Schema.decodeUnknownEffect(schema);
    return yield* Effect.try(() => decode(path.endsWith(".json") ? JSON.parse(text) : Bun.YAML.parse(text))).pipe(Effect.flatten);
  });
}

function repository(repo: string) {
  const url = URL.parse(repo);
  if (url?.hostname && ["https:", "http:", "ssh:", "git:"].includes(url.protocol)) {
    return url.host + url.pathname;
  }
  return /^(?:[^@/:]+@)?([\w.-]+):([\w./-]+)$/.exec(repo)?.slice(1).join("/") ?? "Private repository";
}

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

function differs(a: typeof Entry.Type, b: typeof Remote.Type) {
  return a.repo !== b.repo || a.path !== b.path || a.ref !== b.ref;
}

const unscoped = (id: string) => id.slice("@office/".length);
export const inventory = Effect.fn("office.desktop.inventory")(function* (dir: string) {
  const root = join(dir, ".office");
  const { paths } = yield* publication(dir);
  const lock = join(dir, "office.lock");
  const pins = (yield* kind(lock)) ? (yield* document(lock, Lock)).packages : undefined;
  const desired = (yield* document(join(dir, "office.yaml"), Config)).packages ?? [];
  const published = yield* document(join(root, "selection.json"), Selection);
  const rejected = new Set(yield* document(join(root, "unavailable.json"), Schema.Array(Name)));
  const names = new Set([...core, ...desired.map(e => e.name), ...published.map(e => e.name), ...paths.keys(), ...rejected]);
  names.delete("sdk");

  return yield* Effect.forEach([...names].sort(), name => Effect.gen(function* () {
    const entry = desired.find(e => e.name === name);
    const previous = published.find(e => e.name === name);
    const required = core.includes(name);
    const selection = entry ? "office.yaml" : required ? "Implicit core" : "No longer selected";
    const local = `packages/${name}`;
    const pulled = `.office/packages/${name}`;
    const path = paths.get(name);
    const folder = path && join(dir, path);
    const manifest = folder ? yield* document(join(folder, "package.json"), Manifest).pipe(Effect.orElseSucceed(() => undefined)) : undefined;
    const metadata = manifest?.name === `@office/${name}` ? manifest : undefined;
    const receipt = folder && path === pulled ? yield* document(join(folder, ".source.json"), Receipt).pipe(Effect.orElseSucceed(() => undefined)) : undefined;
    const remote = receipt && "repo" in receipt ? receipt : undefined;
    const requested = entry ?? previous;
    const origin = path === local ? "Local" : remote ? "Remote" : required ? "Core" : receipt ? "Official"
      : requested?.repo ? "Remote" : (yield* kind(join(dir, local))) === "Directory" ? "Local" : "Unknown";
    const pin = pins && Object.hasOwn(pins, name) ? pins[name] : undefined;
    const installed = Boolean(folder && !rejected.has(name));
    const issues: Array<string> = [];
    let drift = false;
    if (!entry && !required) {
      issues.push("No longer selected in office.yaml.");
    }
    if (rejected.has(name)) {
      issues.push("Unavailable in the last publication.");
    } else if (!installed) {
      issues.push("Missing or invalid published link or package directory.");
    } else {
      if (!metadata) {
        issues.push("Package manifest unavailable or invalid.");
      }
      if (path === pulled && !receipt) {
        issues.push("Source receipt unavailable or invalid.");
      }
      if (required && (remote || path === local)) {
        issues.push("Core package is not linked to a built-in copy.");
      } else if (entry?.repo ? !remote || differs(entry, remote) : entry && remote) {
        issues.push("Installed source differs from office.yaml.");
        drift = true;
      }
    }
    if (entry?.repo) {
      if (!pin) {
        issues.push("No pin in office.lock.");
      } else if (differs(entry, pin) || (entry.ref?.match(/^[a-f0-9]{40}$/i) && entry.ref.toLowerCase() !== pin.commit.toLowerCase())) {
        issues.push("Locked source differs from office.yaml.");
        drift = true;
      } else if (remote && remote.commit.toLowerCase() !== pin.commit.toLowerCase()) {
        issues.push("Installed commit differs from office.lock.");
        drift = true;
      }
    }
    const integrations = Object.keys(metadata?.office.integrations ?? {}).map(unscoped);
    const evidence = metadata && folder ? yield* contributions(folder, integrations).pipe(Effect.orElseSucceed(() => undefined)) : undefined;
    if (metadata && !evidence) {
      issues.push("Cannot read contribution files.");
    }
    const dependencies = metadata && (metadata.office.dependencies ?? []).map(unscoped).filter(id => id !== "sdk");
    for (const id of dependencies ?? []) {
      if (!paths.get(id) || rejected.has(id)) {
        issues.push(`Required package ${id} is not installed.`);
      }
    }
    const repo = requested?.repo ?? remote?.repo;
    return {
      name, origin, selection, installed, issues, path,
      status: rejected.has(name) ? "Rejected" : !installed ? "Missing" : drift ? "Drift" : issues.length ? "Review" : "Installed",
      description: metadata?.description, version: metadata?.version,
      dependencies,
      integrations: metadata && integrations,
      contributions: evidence,
      repository: repo ? repository(repo) : undefined, subpath: requested?.path ?? remote?.path,
      ref: requested?.ref, track: requested?.track, locked: pin?.commit,
      installedRepository: remote && remote.repo !== requested?.repo ? repository(remote.repo) : undefined,
      installedPath: remote && remote.path !== requested?.path ? remote.path : undefined,
      installedRef: remote && remote.ref !== requested?.ref ? remote.ref : undefined,
      commit: receipt?.commit.match(/^[a-f0-9]{7,64}$/i)?.[0],
    };
  }), { concurrency: 6 });
});
