import { randomUUID } from "node:crypto";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { Effect, FileSystem, Schema } from "effect";

import type { SelectedOffice, SelectedPackage } from "../../sdk/selection.ts";
import { Identity, Metadata } from "../../sdk/selection-data.ts";
import { effectiveJobs } from "../../packages/cron/effective.ts";
import type { EffectiveJob } from "../../packages/cron/effective.ts";
import { cron } from "../../packages/cron/handles.ts";
import { ScriptPath } from "../../packages/cron/rules.ts";
import type { Gathered } from "../gather.ts";
import { atomicWrite } from "../lib/atomic-write.ts";
import { sha256 } from "../lib/hash.ts";
import type { Office } from "../office.ts";
import { OfficeError } from "../office-error.ts";
import { decodeOptions } from "../parse.ts";
import { privateRecordPath } from "../project/receipt.ts";
import { regularText, validName } from "../project/policy.ts";
import type { Installation } from "../project/receipt.ts";
import { ToolInputs, toolInputs } from "../runtime-policy.ts";
import { Age, Name, SettingValue, Text } from "../schema.ts";
import { authoringPaths, digestFiles, treeFiles } from "./inputs.ts";
import type { StagedPackage } from "./stage.ts";

const Digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const Commit = Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/));
const Absolute = Text.check(Schema.makeFilter(path => isAbsolute(path) && resolve(path) === path));
const Module = Text.check(Schema.makeFilter(path => !/[\\?#%\0]/.test(path) && !path.split("/").some(part => ["", ".", "..", "node_modules", ".git"].includes(part))));
const Settings = Schema.Record(Schema.String, SettingValue);
const Runtime = Schema.Struct({ version: Schema.optionalKey(Text), minimumReleaseAge: Age });
const Resolved = Schema.Struct({
  state: Absolute,
  opencode: Schema.optionalKey(Schema.Struct({
    url: Text, containerUrl: Text, directory: Absolute,
    envCommands: Schema.Record(Text, Text), listenHost: Schema.optionalKey(Schema.Literal("0.0.0.0")),
  })),
  secrets: Schema.optionalKey(Schema.Struct({ executor_owner: Schema.optionalKey(Text), server: Schema.optionalKey(Text) })),
  tools: Schema.Struct({
    minimumReleaseAge: Age, pinsVersions: Schema.Boolean, socketFirewall: Schema.Boolean,
    runtimes: Schema.Struct({ executor: Runtime, mise: Runtime, sfw: Runtime }),
  }),
  plugins: Schema.Array(Schema.Struct({ name: Name, url: Text, ref: Schema.optionalKey(Text) })),
  packages: Schema.Array(Schema.Struct({ name: Name, settings: Settings, minimumReleaseAge: Schema.optionalKey(Age) })),
});

export const Binding = Schema.Struct({
  id: Name,
  namespace: Name,
  collection: Text.check(Schema.makeFilter(validName)),
  commit: Schema.optionalKey(Commit),
  module: Module,
  slot: Schema.optionalKey(Text),
  metadata: Metadata,
  requires: Schema.Array(Name),
  active: Schema.Array(Schema.Struct({ provider: Name, module: Module })),
  input: Settings,
  settings: Settings,
  digest: Digest,
  locatorDigest: Digest,
});
type Binding = typeof Binding.Type;

const Job = Schema.Struct({
  id: Text, owner: Name, schedule: Text, calendar: Text, script: ScriptPath,
}).check(Schema.makeFilter(job => job.owner === "office" && /^office\.[a-z0-9-]+$/.test(job.id) ||
  job.id.startsWith(`package.${job.owner}.`) && /^[a-z0-9-]+$/.test(job.id.slice(`package.${job.owner}.`.length))));

const RecordData = Schema.Struct({
  format: Schema.Literal(1),
  phase: Schema.Literals(["applying", "complete"]),
  token: Text,
  root: Absolute,
  graph: Digest,
  coreRevision: Commit,
  fingerprint: Digest,
  identity: Identity,
  office: Resolved,
  packages: Schema.Array(Binding),
  jobs: Schema.Array(Job),
  toolInputs: ToolInputs,
  deliveries: Schema.Record(Name, Digest),
});
type RecordData = typeof RecordData.Type;

export interface Application {
  readonly installation: Installation;
  readonly selection: SelectedOffice;
  readonly office: Office;
  readonly fingerprint: string;
  readonly jobs?: ReadonlyArray<EffectiveJob>;
  readonly gather?: Gathered;
  readonly staged?: ReadonlyArray<StagedPackage>;
  readonly deliveries?: Readonly<Record<string, string>>;
}

interface Pending {
  readonly root: string;
  readonly token: string;
}

const problem = (message: string) => new OfficeError({ message: `${message}; repair and run office sync` });

export const recordPath = Effect.fn("application.recordPath")(function* (root: string) {
  const file = yield* privateRecordPath(root, "applied");
  if (!isAbsolute(file) || file.startsWith(`${root}/`)) {
    return yield* problem("The private applied record must be outside the office");
  }
  return file;
});

function activeEdges(metadata: Binding["metadata"], ids: ReadonlySet<string>) {
  return Object.entries(metadata.integrations ?? {}).filter(([provider]) => ids.has(provider)).map(([provider, path]) => ({ provider, module: path.slice(2) }));
}

function requirements(entry: SelectedPackage) {
  const ids = new Set(entry.metadata.requires);
  if (entry.definition.secrets && Object.keys(entry.definition.secrets).length) {
    ids.add("secrets");
  }
  return [...ids];
}

function locatorDigest(locator: Locator, digest: string) {
  return sha256(JSON.stringify([locator.collection, locator.commit, locator.module, locator.id, locator.active, digest]));
}

export function matchesBinding(actual: SelectedPackage, item: Binding, selected: ReadonlySet<string>) {
  return actual.id === item.id && (actual.definition.namespace ?? actual.id) === item.namespace &&
    isDeepStrictEqual(actual.metadata, item.metadata) && isDeepStrictEqual(actual.settings, item.settings) &&
    isDeepStrictEqual(actual.input, item.input) && isDeepStrictEqual(requirements(actual), item.requires) &&
    isDeepStrictEqual(activeEdges(actual.metadata, selected), item.active);
}

const decodeRecord = Effect.fnUntraced(function* (root: string, text: string) {
  const record = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(RecordData), decodeOptions)(text).pipe(
    Effect.mapError(() => problem("Invalid applied record")),
  );
  const ids = new Set(record.packages.map(pkg => pkg.id));
  if (record.root !== root || record.office.state === root || record.office.state.startsWith(`${root}/`) ||
      (record.office.opencode && record.office.opencode.directory !== root) ||
      record.office.packages.length !== record.packages.length ||
      record.office.packages.some((entry, index) => entry.name !== record.packages[index].id || !isDeepStrictEqual(entry.settings, record.packages[index].input)) ||
      ids.size !== record.packages.length || record.packages.some(pkg => pkg.metadata.id !== pkg.id || locatorDigest(pkg, pkg.digest) !== pkg.locatorDigest ||
        pkg.requires.some(id => !ids.has(id)) || !isDeepStrictEqual(activeEdges(pkg.metadata, ids), pkg.active)) ||
      new Set(record.jobs.map(job => job.id)).size !== record.jobs.length ||
      record.jobs.some(job => job.id.startsWith("package.") && !ids.has(job.owner))) {
    return yield* problem("Inconsistent applied record");
  }
  return record;
});

const readRecord = Effect.fnUntraced(function* (root: string) {
  const path = yield* recordPath(root);
  const text = yield* regularText(path);
  if (!text) {
    return yield* problem("No completed application");
  }
  const fs = yield* FileSystem.FileSystem;
  if ((yield* fs.lstat(path)).mode & 0o077) {
    return yield* problem(`Expected a private record at ${path}`);
  }
  return yield* decodeRecord(root, text);
}, Effect.catchTag("PlatformError", error => Effect.fail(problem(error.message))));

function resolveOffice({ office, root, identity }: RecordData): Office {
  const { executor, mise, sfw } = office.tools.runtimes;
  const runtime = (item: typeof executor) => ({ version: item.version, minimumReleaseAge: item.minimumReleaseAge });
  return {
    dir: root, name: identity.name, git: identity.git, state: office.state, opencode: office.opencode,
    secrets: office.secrets, plugins: [...office.plugins], socketFirewall: office.tools.socketFirewall,
    tools: { ...office.tools, runtimes: { executor: runtime(executor), mise: runtime(mise), sfw: runtime(sfw) } },
    packages: office.packages.map(entry => ({ ...entry, source: undefined })),
  };
}

export const readCompleted = Effect.fn("application.readCompleted")(function* (source: string | Installation) {
  const record = yield* readRecord(typeof source === "string" ? source : source.root);
  if (record.phase !== "complete") {
    return yield* problem("Application incomplete (applying)");
  }
  if (typeof source !== "string" && (record.graph !== source.graph || record.coreRevision !== source.coreRevision)) {
    return yield* problem("Installed graph differs from the applied graph");
  }
  const jobs = record.jobs.map(job => ({
    ...job, script: join(record.root, job.id.startsWith("package.") ? `.office/packages/${job.owner}` : "", job.script),
  }));
  return { ...record, office: resolveOffice(record), jobs };
});
export type Completed = Effect.Success<ReturnType<typeof readCompleted>>;

type Locator = Pick<Binding, "id" | "collection" | "commit" | "module" | "active">;

/** Resolve only against the verified installation; never use an absolute module path from disk. */
export const bindingSource = Effect.fn("application.bindingSource")(function* (installation: Installation, locator: Locator, paths?: ReadonlySet<string>) {
  const fs = yield* FileSystem.FileSystem;
  const target = installation.collections.find(item => item.name === locator.collection);
  if (!target || target.commit !== locator.commit || !Schema.is(Module)(locator.module)) {
    return yield* problem(`${locator.id}: unknown or changed collection or module`);
  }
  const file = join(target.folder, locator.module);
  const modules = [file, ...locator.active.map(edge => join(dirname(file), edge.module))];
  for (const path of modules) {
    if (!path.startsWith(`${target.folder}/`) || (yield* fs.realPath(path)) !== path || (yield* fs.lstat(path)).type !== "File") {
      return yield* problem(`${locator.id}: redirected or invalid declaration or adapter`);
    }
  }
  const dir = dirname(file);
  const files = yield* treeFiles(dir, target.commit ? {} : { office: installation.root, paths });
  const names = new Set(files.map(item => join(dir, item.path)));
  if (modules.some(path => !names.has(path))) {
    return yield* problem(`${locator.id}: declaration or adapter not included in source files`);
  }
  const digest = yield* digestFiles(dir, files);
  return { file, digest };
}, Effect.catchTag("PlatformError", error => Effect.fail(problem(error.message))));

export const projectedJobs = Effect.fn("application.projectedJobs")(function* ({ gather, jobs, office, staged }: Pick<Application, "office" | "gather" | "jobs" | "staged">) {
  if (jobs) {
    return jobs;
  }
  const settings = gather?.packages.find(item => item.entry.name === "cron")?.settings;
  if (!gather || !settings) {
    return [];
  }
  const entries = gather.entries(cron.jobs).map(entry => ({
    ...entry, folder: staged?.find(item => item.id === entry.owner)?.folder ?? entry.folder,
  }));
  return yield* effectiveJobs(office, entries, settings).pipe(Effect.mapError(error => problem(error.message)));
});

export const beginApplication = Effect.fn("application.begin")(function* (candidate: Application) {
  const { installation, selection, office, fingerprint } = candidate;
  const { root, graph, coreRevision } = installation;
  const fs = yield* FileSystem.FileSystem;
  if (candidate.gather && !candidate.gather.complete) {
    return yield* problem("Cannot publish an incomplete gathering");
  }
  if (office.dir !== root || (yield* fs.realPath(root)) !== root || selection.identity.name !== office.name || !isDeepStrictEqual(office.git, selection.identity.git)) {
    return yield* problem("Office and selection identity do not match");
  }
  const ids = new Set(selection.packages.map(entry => entry.id));
  const staged = new Map(candidate.staged?.map(item => [item.id, item]));
  const paths = candidate.staged ? undefined : yield* authoringPaths(root);
  const packages = yield* Effect.forEach(selection.packages, entry => Effect.gen(function* () {
    const file = yield* Effect.try({ try: () => fileURLToPath(entry.moduleURL), catch: () => problem(`${entry.id}: invalid declaration URL`) });
    const collection = installation.collections.find(item => file.startsWith(`${item.folder}/`));
    if (!collection) {
      return yield* problem(`${entry.id}: declaration is outside the installed collections`);
    }
    const locator = {
      id: entry.id, collection: collection.name, commit: collection.commit, module: relative(collection.folder, file),
      active: activeEdges(entry.metadata, ids),
    };
    const stage = staged.get(entry.id);
    if (candidate.staged && !stage) {
      return yield* problem(`${entry.id}: missing staged package`);
    }
    const digest = stage?.sourceDigest ?? (yield* bindingSource(installation, locator, paths)).digest;
    return {
      ...locator, digest, locatorDigest: locatorDigest(locator, digest), requires: requirements(entry),
      metadata: entry.metadata, namespace: entry.definition.namespace ?? entry.id,
      input: entry.input, settings: entry.settings, slot: entry.slot,
    };
  }));
  const jobs = (yield* projectedJobs(candidate)).map(job => {
    const stage = staged.get(job.owner);
    const delivered = join(root, ".office/packages", job.owner);
    const source = selection.packages.find(item => item.id === job.owner);
    const folders = [delivered, stage?.folder, source && dirname(fileURLToPath(source.moduleURL))];
    const folder = folders.find(path => path && job.script.startsWith(path + "/")) ?? delivered;
    return { ...job, script: relative(job.id.startsWith("package.") ? folder : root, job.script) };
  });
  const token = randomUUID();
  const text = JSON.stringify({
    format: 1, phase: "applying", token, root, graph, coreRevision, fingerprint, identity: selection.identity,
    office: { state: office.state, opencode: office.opencode, secrets: office.secrets, tools: office.tools, plugins: office.plugins, packages: office.packages },
    packages, jobs, toolInputs: toolInputs(candidate.gather?.packages ?? []),
    deliveries: candidate.deliveries ?? Object.fromEntries([...staged.values()].map(item => [item.id, item.digest])),
  });
  yield* decodeRecord(root, text);
  const file = yield* recordPath(root);
  yield* fs.makeDirectory(dirname(file), { mode: 0o700, recursive: true });
  if ((yield* fs.realPath(dirname(file))) !== dirname(file)) {
    return yield* problem("Refusing redirected applied record directory");
  }
  yield* atomicWrite(file, text);
  return { root, token };
}, Effect.catchTag("PlatformError", error => Effect.fail(problem(error.message))));

export const completeApplication = Effect.fn("application.complete")(function* (pending: Pending) {
  const record = yield* readRecord(pending.root);
  if (record.phase !== "applying" || record.token !== pending.token) {
    return yield* problem("Application was superseded or already completed");
  }
  yield* atomicWrite(yield* recordPath(record.root), JSON.stringify({ ...record, phase: "complete" }));
});
