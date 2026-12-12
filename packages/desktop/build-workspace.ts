import { Effect, FileSystem, Path, Schema } from "effect";
import { PackageError } from "@office/core/sdk";
import type { Entry } from "@office/core/sdk";
import { planCopy } from "@office/core/sdk/copy-tree";

const Manifest = Schema.Struct({ package: Schema.Struct({ name: Schema.NonEmptyString }) });

const crateName = Effect.fnUntraced(function* (file: string) {
  const text = yield* FileSystem.FileSystem.use(fs => fs.readFileString(file));
  const manifest = yield* Effect.try(() => Bun.TOML.parse(text)).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Manifest)),
    Effect.mapError(() => new PackageError({ message: `expected a Cargo manifest with a package.name in ${file}` })),
  );

  return manifest.package.name;
});

type Page = Pick<Entry<{ readonly directory: string }>, "owner" | "folder" | "value">;

// Stage a complete tree so removed pages disappear without touching unchanged sources or the target cache.
export const workspace = Effect.fn("desktop.workspace")(function* (source: string, data: string, pages: ReadonlyArray<Page>) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const app = path.join(data, "app");
  const stage = yield* fs.makeTempDirectoryScoped({ directory: data, prefix: "workspace-" });
  const dependencies = [];
  const entries = [];

  yield* fs.copy(source, stage);
  yield* fs.makeDirectory(path.join(stage, "pages"), { recursive: true });
  for (const [index, { owner, folder, value }] of pages.entries()) {
    const alias = `page${index}`;
    const crate = path.join(folder, value.directory);
    const name = yield* crateName(path.join(crate, "Cargo.toml"));

    yield* fs.copy(crate, path.join(stage, "pages", alias));
    dependencies.push(`[dependencies.${alias}]\npackage = ${JSON.stringify(name)}\npath = "pages/${alias}"\n`);
    entries.push(`(${JSON.stringify(owner)}, ${alias}::page())`);
  }

  const template = yield* fs.readFileString(path.join(stage, "Cargo.template"));
  yield* fs.writeFileString(path.join(stage, "Cargo.toml"), `${template}\n${dependencies.join("\n")}`);
  yield* fs.writeFileString(path.join(stage, "src/pages.rs"), `fn pages() -> Vec<(&'static str, Box<dyn office_ui::Page>)> { vec![${entries.join(", ")}] }\n`);
  const lock = path.join(app, "Cargo.lock");
  if (yield* fs.exists(lock)) {
    yield* fs.copyFile(lock, path.join(stage, "Cargo.lock"));
  }
  const plan = yield* planCopy(stage, app);
  yield* plan.write(data);

  return app;
}, Effect.scoped);
