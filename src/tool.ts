// The tool's own files (the template, the built-in packages with their plugin bundles and the base
// compose file), its version, and the command that runs it. In the compiled
// executable the files are embedded assets under import.meta.dir (/$bunfs/root); run from a
// checkout, they are the repository's.
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { Config, Effect, FileSystem, Stream } from "effect";
import type { PlatformError } from "effect/PlatformError";
import { ChildProcess } from "effect/process";

import manifest from "../package.json";
import { sha256 } from "./lib/hash.ts";
import { OfficeError } from "./office.ts";

/** The full commit `src/build.ts` compiled from, with "+uncommitted" for a tree with changes. Defined only in the executable. */
declare const OFFICE_COMMIT: string;

/** The version `src/build.ts` compiled, such as 0.1.0 or a release's 0.1.0-20261116T154210Z. Defined only in the executable. */
declare const OFFICE_VERSION: string;

const root = Bun.isStandaloneExecutable ? import.meta.dir : resolve(import.meta.dir, "..");

/** The tool's GitHub repository, which publishes its releases and first-party packages. */
export const toolRepository = "meeaster/opencode-office";

/** A path inside the tool's files, such as "template/office" or "packages/knowledge". */
export function toolPath(path: string): string {
  return join(root, path);
}

/**
 * The asset folders and files `src/build.ts` embeds as they are, each a path relative to the
 * repository root (`sdk` is the SDK's source, which sync writes beside an office's packages for
 * editors). It also embeds `packages/` as offices get the built-in packages, staged per build.
 */
export const assets = ["template", "LICENSE", "compose.yaml", "sdk"];

/**
 * The built-in packages whose `plugin/` an office gets as one bundled `index.js`, because the
 * plugin imports the tool's own code: the office.yaml schema and its libraries, or the applied
 * settings reader, `@office/sdk/applied-settings`.
 */
export const bundledPlugins = ["artifact-share", "aws-emulator", "browser", "design", "knowledge", "office"];

/** What OpenCode supplies to every plugin at runtime, so a bundle leaves it out. */
const pluginRuntime = ["effect", "effect/*", "@opencode/plugin", "@opencode/plugin/*"];

/**
 * A built-in package's plugin bundled into one `index.js` with what it imports but what OpenCode
 * supplies (`effect` and `@opencode/plugin`), so an office's copy needs no packages. The header
 * says where it comes from.
 */
export const bundlePlugin = Effect.fn("tool.bundlePlugin")(function* (name: string) {
  // Bun names each bundled module in a comment, relative to the current folder; building from the
  // repository keeps the bundle the same wherever `office` runs, and free of the machine's paths.
  const result = yield* Effect.acquireUseRelease(
    Effect.sync(() => {
      const previous = process.cwd();

      process.chdir(root);

      return previous;
    }),
    () => Effect.promise(() => Bun.build({
      entrypoints: [toolPath(`packages/${name}/plugin/index.ts`)],
      target: "bun",
      external: pluginRuntime,
      banner: `// The ${name} package's plugin, bundled by the office tool from its packages/${name}/plugin/. \`office sync\` restores this copy; change the tool's.`,
    })),
    previous => Effect.sync(() => process.chdir(previous)),
  );

  const [output] = result.outputs;

  if (!result.success || output === undefined) return yield* Effect.die(new AggregateError(result.logs, `bundling the ${name} plugin failed`));

  return yield* Effect.promise(() => output.text());
});

/** The names of the built-in packages: every folder of the tool's `packages/`. */
export const builtinPackages = Effect.fn("tool.builtinPackages")(function* () {
  const entries = yield* (yield* FileSystem.FileSystem).readDirectoryEntries(toolPath("packages"));

  return entries.filter((entry) => entry.type === "Directory").map((entry) => entry.name);
}, Effect.catchTag("PlatformError", error => Effect.fail(new OfficeError({ message: error.message }))));

/** A built-in package's tests, which stay in the tool: `pnpm test` runs them, and an office never does. */
export const packageTests = "test/";

// Decoded keeping a byte-order mark, as readFileSync's "utf8" did: the files are the tool's text.
const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });

/**
 * The files of a built-in package as an office holds it, by path: the package without its tests,
 * with the tool's licence, and a bundled plugin as its one built `plugin/index.js`. The executable embeds them
 * that way (`src/build.ts`); run from a checkout, the plugin is bundled now.
 */
export const builtinFiles = Effect.fn("tool.builtinFiles")(function* (name: string) {
  const fs = yield* FileSystem.FileSystem;
  const read = (path: string) => fs.readFile(toolPath(path)).pipe(Effect.map(bytes => utf8.decode(bytes)));
  const folder = `packages/${name}`;
  const bundled = !Bun.isStandaloneExecutable && bundledPlugins.includes(name);
  const files = new Map<string, string>();

  for (const file of yield* toolFiles(folder)) {
    if (!file.startsWith(packageTests) && !(bundled && file.startsWith("plugin/"))) files.set(file, yield* read(`${folder}/${file}`));
  }

  if (bundled) files.set("plugin/index.js", yield* bundlePlugin(name));

  files.set("LICENSE", yield* read("LICENSE"));

  return new Map([...files].sort(([a], [b]) => a.localeCompare(b)));
}, Effect.catchTag("PlatformError", error => Effect.fail(new OfficeError({ message: error.message }))));

/**
 * Writes a tool file to `target`. Embedded files lose their mode, so scripts are recognised by
 * name: every executable the tool ships is a `.sh` file.
 */
export const writeToolFile = Effect.fn("tool.writeToolFile")(function* (target: string, content: string) {
  const fs = yield* FileSystem.FileSystem;

  yield* fs.makeDirectory(dirname(target), { recursive: true });
  yield* fs.writeFileString(target, content, { mode: target.endsWith(".sh") ? 0o755 : 0o644 });
}, Effect.catchTag("PlatformError", error => Effect.fail(new OfficeError({ message: error.message }))));

/** Every file under a tool folder, as paths relative to it, sorted. */
export const toolFiles = Effect.fn("tool.toolFiles")(function* (folder: string) {
  const fs = yield* FileSystem.FileSystem;
  const files: string[] = [];

  const walk = (path: string): Effect.Effect<void, PlatformError> => Effect.gen(function* () {
    for (const entry of yield* fs.readDirectoryEntries(toolPath(join(folder, path)))) {
      if (entry.type === "Directory") yield* walk(join(path, entry.name));
      else if (entry.type === "File") files.push(join(path, entry.name));
    }
  });

  yield* walk("");

  return files.sort();
}, Effect.catchTag("PlatformError", error => Effect.fail(new OfficeError({ message: error.message }))));

/** git's trimmed output in the checkout; a failure quotes its standard error, as execFileSync's did. */
const checkoutGit = Effect.fnUntraced(function* (args: string[]) {
  const [stdout, stderr, status] = yield* Effect.scoped(Effect.gen(function* () {
    const child = yield* ChildProcess.make("git", args, { cwd: root, detached: false, stdin: "ignore" });

    return yield* Effect.all([Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode], { concurrency: "unbounded" });
  }));

  if (Number(status) !== 0) return yield* new OfficeError({ message: `Command failed: git ${args.join(" ")}\n${stderr}` });

  return stdout.trim();
}, Effect.catchTag("PlatformError", error => Effect.fail(new OfficeError({ message: error.message }))));

/** The full commit of the checkout, for a run from source; "+uncommitted" when the tree has changes. */
export const checkoutCommit = Effect.fn("tool.checkoutCommit")(function* () {
  return `${yield* checkoutGit(["rev-parse", "HEAD"])}${(yield* checkoutGit(["status", "--porcelain"])) === "" ? "" : "+uncommitted"}`;
});

/** The full commit the tool was built from (run from a checkout, its HEAD), and whether the tree had changes. */
export const buildCommit = Effect.fn("tool.buildCommit")(function* () {
  const [sha = "", dirty] = (Bun.isStandaloneExecutable ? OFFICE_COMMIT : yield* checkoutCommit()).split("+");

  return { sha, dirty: dirty !== undefined };
});

/** What an `office` was built from: its version, the commit's 12-character hash, and whether the tree had changes. */
export type Build = { version: string; commit: string; dirty: boolean };

export const build = Effect.fn("tool.build")(function* () {
  const { sha, dirty } = yield* buildCommit();

  return { version: Bun.isStandaloneExecutable ? OFFICE_VERSION : manifest.version, commit: sha.slice(0, 12), dirty } satisfies Build;
});

/** The `effect` the tool carries and gives every package definition: its manifest's exact pin. */
export const effectVersion: string = manifest.dependencies.effect;

/** `office --version`: the version and the commit it was built from. */
export const version = Effect.fn("tool.version")(function* () {
  const { version: built, commit, dirty } = yield* build();

  return `office ${built} (commit ${commit}${dirty ? ", built with uncommitted changes" : ""})`;
});

/** How a systemd unit runs this office command: the executable itself, or the checkout's launcher. */
export function officeCommand(): string {
  return Bun.isStandaloneExecutable ? process.execPath : toolPath("bin/office");
}

/**
 * The tool's compose.yaml as a real file, for Docker, which can't read files inside the
 * executable. It is unpacked once per content under ~/.cache/office/, so a build with a different
 * file never reuses a stale one; older folders are removed.
 */
export const unpackedCompose = Effect.fn("tool.unpackedCompose")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const exists = (path: string) => fs.exists(path).pipe(Effect.orElseSucceed(() => false));
  // Decoded keeping a byte-order mark, as readFileSync's "utf8" did: it is the file Docker reads.
  const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(yield* fs.readFile(toolPath("compose.yaml")));
  const home = yield* Config.String("HOME").pipe(Config.withDefault(homedir()), Effect.orDie);
  const cache = join(yield* Config.String("XDG_CACHE_HOME").pipe(Config.withDefault(join(home, ".cache")), Effect.orDie), "office");
  const dir = join(cache, `compose-${sha256(text).slice(0, 16)}`);
  const file = join(dir, "compose.yaml");

  if (yield* exists(dir)) return file;

  for (const entry of (yield* exists(cache)) ? yield* fs.readDirectory(cache) : []) {
    if (entry.startsWith("compose-")) yield* fs.remove(join(cache, entry), { recursive: true, force: true });
  }

  // Written beside the final folder and renamed, so an interrupted unpack is never used.
  const staging = `${dir}.${process.pid}`;

  yield* writeToolFile(join(staging, "compose.yaml"), text);
  yield* fs.rename(staging, dir);

  return file;
}, Effect.catchTag("PlatformError", error => Effect.fail(new OfficeError({ message: error.message }))));
