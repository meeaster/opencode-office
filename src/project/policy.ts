import { dirname, isAbsolute, join, resolve } from "node:path";
import { Effect, FileSystem, Result, Schema } from "effect";
import { parse } from "yaml";

import { WorkspaceMembers, auxiliaryMembers } from "../../sdk/workspace-members.ts";
import { sha256 } from "../lib/hash.ts";
import { machineFile } from "../machine-file.ts";
import { OfficeError } from "../office-error.ts";
import { parseJson } from "../parse.ts";

export const core = "@office/core";
export const platform = "@effect/platform-bun";
export const lockName = "pnpm-lock.yaml";
export const problem = (message: string) => new OfficeError({ message });

/** Whether `file` is an absolute path outside the project at `root` and outside any node_modules: where the launcher's tools must be. */
export const outside = (root: string, file: string) => isAbsolute(file) && resolve(file) !== root && !resolve(file).startsWith(`${root}/`) && !file.includes("/node_modules/");

const Marker = Schema.Struct({ office: Schema.Struct({ format: Schema.Literal(1) }) });
const Versions = Schema.Record(Schema.String, Schema.String);
const forbidden = Schema.optionalKey(Schema.Never);
export const Manifest = Schema.Struct({
  name: Schema.NonEmptyString,
  version: Schema.optionalKey(Schema.String),
  dependencies: Schema.optionalKey(Versions),
  devDependencies: Schema.optionalKey(Versions),
  optionalDependencies: Schema.optionalKey(Versions),
  peerDependencies: Schema.optionalKey(Versions),
  officeLauncherProtocol: Schema.optionalKey(Schema.Unknown),
  packageManager: Schema.optionalKey(Schema.String),
});
export type Manifest = typeof Manifest.Type;
const PolicyManifest = Schema.Struct({
  ...Manifest.fields, overrides: forbidden, pnpm: forbidden, resolutions: forbidden, devEngines: forbidden, workspaces: forbidden,
});
export const approvedOverrides: typeof Versions.Type = {
  "@effect/platform-bun@4.1.0>@effect/platform-node-shared": "4.1.0",
};
export const dependencyOverrides = Schema.optionalKey(Versions.check(
  Schema.makeFilter(overrides => Object.entries(overrides).every(([key, value]) => approvedOverrides[key] === value)),
));
const Workspace = Schema.Struct({
  overrides: dependencyOverrides,
  packages: WorkspaceMembers,
  autoInstallPeers: Schema.Literal(false),
  strictPeerDependencies: Schema.Literal(true),
  blockExoticSubdeps: Schema.Literal(true),
  minimumReleaseAge: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isMultipleOf(60)),
  saveExact: Schema.optionalKey(Schema.Literal(true)),
});

const entry = (path: string) => FileSystem.FileSystem.use(fs => fs.lstat(path).pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined))));

export const regularText = Effect.fn("project.regularText")(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  const info = yield* entry(path);
  if (!info) {
    return undefined;
  }
  if (info.type !== "File" || (yield* fs.realPath(path)) !== path) {
    return yield* problem(`${path}: expected a regular file without links`);
  }
  return yield* fs.readFileString(path);
});

export const discoverProject = Effect.fn("project.discover")(function* (start: string, explicit = false) {
  const fs = yield* FileSystem.FileSystem;
  let dir = yield* fs.realPath(start);
  while (true) {
    const file = join(dir, "package.json");
    if ((yield* entry(file))?.type === "File") {
      const parsed = parseJson(yield* fs.readFileString(file));
      if (Result.isSuccess(parsed) && Schema.is(Marker)(parsed.success)) {
        return dir;
      }
    }
    if (explicit || dirname(dir) === dir) {
      return yield* problem(`${start}: no package.json marked office.format: 1`);
    }
    dir = dirname(dir);
  }
}, Effect.catchTag("PlatformError", error => Effect.fail(problem(error.message))));

export function readManifest(text: string, label: string, policy = false) {
  const parsed = parseJson(text);
  if (Result.isFailure(parsed)) {
    return Result.fail(problem(`${label}: invalid JSON`));
  }
  const schema: Schema.Decoder<Manifest> = policy ? PolicyManifest : Manifest;
  return Schema.decodeUnknownResult(schema)(parsed.success).pipe(Result.mapError(() => problem(`${label}: invalid manifest or unsupported package manager overrides`)));
}

export const fullCommit = /^[0-9a-f]{40}$/;
export const validName = (name: string) => /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(name) && name !== "node_modules";
const gitPattern = /^git\+((?:https:\/\/|ssh:\/\/(?:git@)?)[a-zA-Z0-9.-]+(?::\d+)?\/[\w./-]+|file:\/\/\/[\w./-]+)#([\w][\w./-]*)(?:&path:(\/[\w./-]+))?$/;
export type GitSource = { repo: string; ref: string; path: string };

export function gitSource(spec: string): GitSource | undefined {
  const match = gitPattern.exec(spec);
  if (!match) {
    return undefined;
  }
  const [, repo, ref, path = ""] = match;
  if (!URL.canParse(repo) || [repo.split("://")[1], path, ref].some(value => /(?:^|\/)\.{1,2}(?:\/|$)|\/\/|\/$/.test(value))) {
    return undefined;
  }
  return { repo, ref, path };
}

const registryOnly = (deps: Manifest["dependencies"], reserved: ReadonlySet<string>) =>
  Object.entries(deps ?? {}).every(([name, spec]) => validName(name) && !reserved.has(name) && !/[:/@\\#]/.test(spec));

export const workspacePolicy = (yaml: string) =>
  Effect.try({
    try: () => Schema.decodeUnknownResult(Workspace, { onExcessProperty: "error" })(parse(yaml)),
    catch: () => problem("Invalid pnpm-workspace.yaml"),
  }).pipe(Effect.flatMap(Effect.fromResult), Effect.catchTag("SchemaError", () => Effect.fail(problem(
    "Unsupported pnpm-workspace.yaml: require packages/* or named test workspaces, autoInstallPeers: false, strictPeerDependencies and blockExoticSubdeps: true, whole-hour minimumReleaseAge in minutes and no unapproved overrides",
  ))));

export const projectPolicy = Effect.fn("project.policy")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const files = new Map<string, string>();
  const required = Effect.fnUntraced(function* (name: string) {
    const text = yield* regularText(join(root, name));
    if (text === undefined) {
      return yield* problem(`${name} is missing`);
    }
    files.set(name, text);
    return text;
  });
  const manifest = yield* Effect.fromResult(readManifest(yield* required("package.json"), "package.json", true));
  if (manifest.packageManager !== undefined) {
    return yield* problem(`package.json: remove packageManager; the pnpm line in ${machineFile} chooses pnpm`);
  }
  const yaml = yield* required("pnpm-workspace.yaml");
  const workspace = yield* workspacePolicy(yaml);
  const dependencies: Readonly<Record<string, string>> = manifest.dependencies ?? {};
  const reserved = new Set(Object.keys(dependencies));
  if (!dependencies[core] || !/^\d+\.\d+\.\d+$/.test(dependencies.effect) || dependencies.effect !== dependencies[platform]) {
    return yield* problem(`Pin ${core} from Git and matching exact effect and ${platform} versions in dependencies`);
  }
  if (!registryOnly(manifest.devDependencies, reserved) || manifest.optionalDependencies || manifest.peerDependencies) {
    return yield* problem("Use ordinary registry devDependencies only and declare all collections in dependencies");
  }
  const git = new Map<string, GitSource>();
  for (const [name, spec] of Object.entries(dependencies)) {
    if (!validName(name)) {
      return yield* problem("Invalid root dependency name");
    }
    if (name === "effect" || name === platform || (spec === "workspace:*" && name !== core)) {
      continue;
    }
    const source = gitSource(spec);
    if (!source || (name === core && source.path)) {
      return yield* problem(`${name}: expected credential-free Git URL with branch, tag or SHA${name === core ? " at repository root" : " or workspace:*"}`);
    }
    git.set(name, source);
  }
  const locals = new Map<string, { path: string; manifest: Manifest }>();
  const packages = join(root, "packages");
  if (workspace.packages.includes("packages/*") && (yield* entry(packages))) {
    if ((yield* fs.lstat(packages)).type !== "Directory") {
      return yield* problem("packages must be a real directory");
    }
    for (const folder of (yield* fs.readDirectory(packages)).sort()) {
      if (folder.startsWith(".") || folder === "node_modules") {
        continue;
      }
      const path = `packages/${folder}`;
      if ((yield* fs.lstat(join(root, path))).type !== "Directory") {
        return yield* problem(`${path} must be a real directory`);
      }
      const name = `${path}/package.json`;
      const member = yield* Effect.fromResult(readManifest(yield* required(name), name, true));
      if (dependencies[member.name] !== "workspace:*" || locals.has(member.name)) {
        return yield* problem(`${name}: expected a unique root workspace:* dependency`);
      }
      if (![member.dependencies, member.devDependencies, member.optionalDependencies].every(deps => registryOnly(deps, reserved))) {
        return yield* problem(`${name}: use only peers for Office collections and Effect`);
      }
      locals.set(member.name, { path, manifest: member });
    }
  }
  for (const path of auxiliaryMembers(workspace.packages)) {
    const name = path + "/package.json";
    const host = yield* Effect.fromResult(readManifest(yield* required(name), name, true));
    if (host.dependencies || host.optionalDependencies || !registryOnly(host.devDependencies, new Set([...git.keys(), ...locals.keys()]))) {
      return yield* problem(`${name}: expected registry devDependencies only`);
    }
  }
  for (const name of reserved) {
    if (dependencies[name] === "workspace:*" && !locals.has(name)) {
      return yield* problem(`${name}: missing workspace member`);
    }
  }
  for (const folder of ["", ...[...files.keys()].flatMap(file => file.endsWith("/package.json") ? [dirname(file)] : [])]) {
    for (const config of [".npmrc", ".pnpmfile.cjs", ".pnpmfile.mjs", ".pnpmfile.js", "pnpmfile.cjs"]) {
      if (yield* entry(join(root, folder, config))) {
        return yield* problem(`Unsupported project configuration: ${join(folder, config)}`);
      }
    }
    const modules = yield* entry(join(root, folder, "node_modules"));
    if (modules && modules.type !== "Directory") {
      return yield* problem(`Refusing redirected ${folder}/node_modules`);
    }
  }
  const hashes = Object.fromEntries([...files].map(([name, content]) => [name, sha256(content)]));
  const lock = yield* regularText(join(root, lockName));
  return { root, files, hashes, lock, dependencies, git, locals, minimumReleaseAgeHours: workspace.minimumReleaseAge / 60 };
});
export type Policy = Effect.Success<ReturnType<typeof projectPolicy>>;
