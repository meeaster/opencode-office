import { dirname, join } from "node:path";
import { Effect, FileSystem, Schema } from "effect";
import { pulledFolder } from "../bound-paths.ts";
import type { GatheredPackage } from "../gather.ts";
import { sha256 } from "../lib/hash.ts";
import type { Office } from "../office.ts";
import { OfficeError } from "../office-error.ts";
import { regularText } from "../project/policy.ts";
import { privateRecordPath } from "../project/receipt.ts";
import { digestFiles, treeFiles } from "./inputs.ts";

const options = {
  target: "bun" as const,
  env: "disable" as const,
  macros: false,
  minify: true,
  throw: false,
  banner: "#!/usr/bin/env -S -u BUN_OPTIONS -u NODE_OPTIONS -u NODE_PATH bun --no-install --no-env-file --config=/dev/null",
};

const Receipt = Schema.fromJsonString(Schema.Struct({
  imports: Schema.Array(Schema.Tuple([Schema.String, Schema.Array(Schema.String)])),
  key: Schema.String,
}));
const Applied = Schema.fromJsonString(Schema.Struct({
  root: Schema.String, phase: Schema.Literal("complete"), deliveries: Schema.Struct({ secrets: Schema.String }),
}));

const keyFor = Effect.fnUntraced(function* (entry: string, imports: typeof Receipt.Type["imports"], loaded?: ReadonlySet<string>) {
  const fs = yield* FileSystem.FileSystem;
  const resolved = yield* Effect.try(() => imports.map(([dir, names]) => names.map(name => Bun.resolveSync(name, dir))));
  const files = [...new Set([entry, ...resolved.flat()])].sort();
  // Only issue a receipt if replaying resolution accounts for every module Bun loaded.
  if (loaded && (files.length !== loaded.size || files.some(path => !loaded.has(path)))) {
    return;
  }
  const scopes = new Set(files.map(path => dirname(path)));
  for (const dir of scopes) {
    if (dirname(dir) !== dir && !dir.endsWith("/node_modules")) {
      scopes.add(dirname(dir));
    }
  }
  const configs = [...scopes].flatMap(dir => [join(dir, "package.json"), join(dir, "tsconfig.json")]);
  const metadata = yield* Effect.forEach(configs, regularText, { concurrency: 8 });
  // An inherited compiler config has inputs outside these scopes.
  if (metadata.some((text, i) => configs[i].endsWith("/tsconfig.json") && text?.includes("extends"))) {
    return;
  }
  const hashes = yield* Effect.forEach(files, Effect.fnUntraced(function* (path) {
    return sha256(yield* fs.readFile(path));
  }), { concurrency: 8 });
  return sha256(JSON.stringify([Bun.version, Bun.revision, options, entry, resolved, metadata, hashes]));
}, Effect.orElseSucceed(() => undefined));

const reuse = Effect.fnUntraced(function* (root: string, entry: string) {
  const fs = yield* FileSystem.FileSystem;
  const record = yield* privateRecordPath(root, "applied");
  if (record.startsWith(root + "/") || ((yield* fs.lstat(record)).mode & 0o077)) {
    return;
  }
  const applied = yield* Schema.decodeUnknownEffect(Applied)(yield* regularText(record));
  const dir = join(root, pulledFolder, "secrets");
  if (applied.root !== root || (yield* digestFiles(dir, yield* treeFiles(dir))) !== applied.deliveries.secrets) {
    return;
  }
  const receipt = yield* fs.readFileString(join(dir, "generated.build.json"));
  const { imports, key } = yield* Schema.decodeUnknownEffect(Receipt)(receipt);
  if ((yield* keyFor(entry, imports)) === key) {
    return { script: yield* fs.readFileString(join(dir, "generated.js")), receipt };
  }
}, Effect.orElseSucceed(() => undefined));

const standalone = Effect.fnUntraced(function* (entry: string) {
  // Bun's metafile omits modules it loaded and then tree-shook.
  const loaded = new Set<string>();
  const requests = new Map<string, Set<string>>();
  const trace: Bun.BunPlugin = {
    name: "reader-inputs",
    setup(builder) {
      builder.onLoad({ filter: /.*/ }, ({ path }) => { loaded.add(path); });
      builder.onResolve({ filter: /.*/ }, ({ importer, path }) => {
        if (importer) {
          const dir = dirname(importer);
          const names = requests.get(dir) ?? new Set<string>();
          names.add(path);
          requests.set(dir, names);
        }
      });
    },
  };
  const failed = (why: string) => new OfficeError({ message: `cannot bundle ${entry}: ${why}` });
  const result = yield* Effect.tryPromise({
    try: () => Bun.build({ ...options, entrypoints: [entry], plugins: [trace] }),
    catch: reason => failed(reason instanceof Error ? reason.message : String(reason)),
  });
  if (!result.success) {
    return yield* failed(result.logs.map(log => log.message).join("; "));
  }
  const [output] = result.outputs;
  if (result.outputs.length !== 1 || output?.kind !== "entry-point") {
    return yield* failed("expected a single executable script");
  }
  const imports = [...requests].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([dir, names]) => [dir, [...names].sort()] as const);
  const key = yield* keyFor(entry, imports, loaded);
  return { script: yield* Effect.promise(() => output.text()), receipt: key && JSON.stringify({ imports, key }) };
});

export const stageGeneratedReader = Effect.fn("publication.stageGeneratedReader")(function* (
  office: Office, packages: ReadonlyArray<GatheredPackage>, source: string, folder: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const entrypoint = join(source, "generated-helper.ts");
  const { script, receipt } = (yield* reuse(office.dir, entrypoint)) ?? (yield* standalone(entrypoint));
  if (receipt) {
    yield* fs.writeFileString(join(folder, "generated.build.json"), receipt, { flag: "wx", mode: 0o600 });
  }
  const generated = packages.flatMap(({ entry, manifest }) => Object.keys(manifest.secrets).map(key => [entry.name, key]));
  const machine = sha256(JSON.stringify([office.dir, office.name, office.state]));
  const executable = join(folder, "generated.js");
  yield* fs.writeFileString(executable, script, { flag: "wx" });
  yield* fs.chmod(executable, 0o755);
  yield* fs.writeFileString(join(folder, "generated.json"), JSON.stringify({ machine, generated }), { flag: "wx", mode: 0o600 });
});
