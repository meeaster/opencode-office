import { relative, resolve } from "node:path";
import { Effect, Schema } from "effect";

/** What OpenCode supplies to every plugin at runtime, so a bundle leaves it out. */
const pluginRuntime = ["effect", "effect/*", "@opencode/plugin", "@opencode/plugin/*"];

/** A plugin entry that can't be bundled: an import that resolves to nothing, or a file a bundle can't carry. */
export class PluginBundleError extends Schema.TaggedError<PluginBundleError>()("PluginBundleError", { message: Schema.String }) {}

/**
 * Bundles one plugin entry into one module with what it imports but what OpenCode supplies, Node's
 * and Bun's built-ins. Nothing it bundles runs: macros are refused, the environment isn't inlined,
 * and no bundler plugin or bunfig.toml applies. Paths in the bundle, and the `inputs` it read, are
 * relative to `base`, so the same sources give the same bytes wherever `base` is.
 */
export const bundleEntry = Effect.fn("pluginBundle.bundleEntry")(function* (base: string, entry: string, banner: string) {
  const options = {
    entrypoints: [entry],
    target: "bun" as const,
    external: pluginRuntime,
    banner,
    env: "disable" as const,
    metafile: true,
    throw: false,
    // Bun's types don't name it yet; without it an import `with { type: "macro" }` runs at bundle time.
    macros: false,
  };

  // Bun names each bundled module in a comment relative to the current folder, which `root` doesn't change.
  const result = yield* Effect.acquireUseRelease(
    Effect.sync(() => {
      const previous = process.cwd();

      process.chdir(base);

      return previous;
    }),
    () => Effect.tryPromise({ try: () => Bun.build(options), catch: error => new PluginBundleError({ message: error instanceof Error ? error.message : String(error) }) }),
    previous => Effect.sync(() => process.chdir(previous)),
  );

  if (!result.success) {
    return yield* new PluginBundleError({ message: [...new Set(result.logs.filter(log => log.level === "error").map(log => problem(base, log)))].join("; ") || "the bundler failed" });
  }

  const extra = result.outputs.filter(output => output.kind !== "entry-point");
  const [output] = result.outputs;

  if (extra.length || output === undefined) {
    return yield* new PluginBundleError({ message: `it imports files a bundle can't carry (${extra.map(file => relative(".", file.path)).join(", ")})` });
  }

  return { text: yield* Effect.promise(() => output.text()), inputs: Object.keys(result.metafile?.inputs ?? {}).sort() };
});

/** What a `--bundle-plugin` child prints: the bundle and its inputs, or why it can't be made. */
export const BundleOutcome = Schema.Union([
  Schema.Struct({ text: Schema.String, inputs: Schema.Array(Schema.String) }),
  Schema.Struct({ failure: Schema.String }),
]);

/**
 * `office --bundle-plugin <base> <entry> <banner>`: bundles in a process of its own, whose module
 * resolution has seen no earlier state of the folders it reads, and prints the outcome as JSON.
 */
export const bundleChild = Effect.fn("pluginBundle.bundleChild")(function* (args: ReadonlyArray<string>) {
  const [base = "", entry = "", banner = ""] = args;
  const outcome: typeof BundleOutcome.Type = yield* bundleEntry(base, entry, banner).pipe(Effect.catchTag("PluginBundleError", error => Effect.succeed({ failure: error.message })));

  yield* Effect.sync(() => process.stdout.write(JSON.stringify(outcome)));
});

function problem(base: string, log: BuildMessage | ResolveMessage) {
  const file = log.position?.file ? relative(base, resolve(base, log.position.file)) : undefined;

  if (log.name === "ResolveMessage") {
    return `${file ?? relative(base, resolve(base, log.referrer))} imports "${log.specifier}", which resolves to nothing`;
  }

  return file ? `${file}: ${log.message}` : log.message;
}
