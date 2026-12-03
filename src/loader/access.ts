// The repositories packages declare they read or push to, for `office setup`'s GitHub plan and
// reads and `office check`'s login checks. A package declares them in a module of its own, the one
// its package.json names in `office.access`, so they are known before any package set exists:
// a fresh office's first setup plans access from office.yaml's settings as they are now, before it
// clones anything or loads any definition. Built-in packages' declarations come from this
// executable and local packages' from `packages/`; a Git package's code isn't fetched yet and
// isn't asked. The modules run in an evaluator process of their own, as package code always does.
import { dirname, join } from "node:path";
import { Effect, FileSystem, Result, Schema } from "effect";

import { OfficeError } from "../office.ts";
import type { Office } from "../office.ts";
import { readPackageJson } from "./sources/manifest.ts";
import { runEvaluator } from "./worker.ts";
import { resolvePackages } from "./sources/selection.ts";
import { decode, openDecodeOptions } from "../parse.ts";
import { SettingValue } from "../schema.ts";
import { accessWithSdk, registerSdk, sdkDefault } from "./definitions/sdk.ts";
import { builtinFiles, toolPath } from "../tool.ts";

/** A repository a package declared, under the package's name. */
export type DeclaredAccess = { owner: string; name: string; url: string; access: "read" | "read-write" };

// What the first process asks the evaluator, through a file of the temporary folder.
const Request = Schema.Struct({ owner: Schema.String, module: Schema.String, settings: Schema.Record(Schema.String, SettingValue) });

type Request = typeof Request.Type;

const Source = Schema.Struct({
  name: Schema.NonEmptyString,
  url: Schema.NonEmptyString,
  access: Schema.Literals(["read", "read-write"]),
});

const Sources = Schema.Array(Source);

// The evaluator checked each source strictly before writing its answer.
const Answer = Schema.Union([
  Schema.Struct({ owner: Schema.String, sources: Sources }),
  Schema.Struct({ owner: Schema.String, error: Schema.String }),
]);

type Answer = typeof Answer.Type;

const BuiltinDeclaration = Schema.Struct({ office: Schema.Struct({ access: Schema.String }) });

// JSON has no undefined, so a present `access` key is a value.
const AccessField = Schema.Struct({ office: Schema.Struct({ access: Schema.Unknown }) });

/** Whether the file at `path` reads as JSON that `schema` accepts; false when it doesn't read. */
const fileIs = (path: string, schema: Schema.ConstraintDecoder<unknown>) => FileSystem.FileSystem.pipe(
  Effect.flatMap(fs => fs.readFileString(path)),
  Effect.map(text => Result.isSuccess(Schema.decodeUnknownResult(Schema.fromJsonString(schema))(text))),
  Effect.orElseSucceed(() => false),
);

/** Whether a built-in package's package.json names an access declaration, read without unpacking the package. */
const builtinDeclares = (name: string) => fileIs(toolPath(`packages/${name}/package.json`), BuiltinDeclaration);

/** Whether the package.json in `dir` has an `office.access` field, whatever its value. */
const namesAccess = (dir: string) => fileIs(join(dir, "package.json"), AccessField);

/** Writes a built-in package's files into `folder`, as an office would hold them. */
const unpack = Effect.fnUntraced(function* (name: string, folder: string) {
  const fs = yield* FileSystem.FileSystem;

  for (const [file, content] of yield* builtinFiles(name)) {
    yield* fs.makeDirectory(dirname(join(folder, file)), { recursive: true });
    yield* fs.writeFileString(join(folder, file), content);
  }
});

/**
 * The repositories the selected built-in and local packages declare, from office.yaml's settings
 * now, and a problem for each declaration that doesn't read or run. Loads no definition.
 */
export const declaredAccess = Effect.fn("access.declaredAccess")(function* (office: Office) {
  const fs = yield* FileSystem.FileSystem;
  const selection = yield* resolvePackages(office);

  return yield* Effect.scoped(Effect.gen(function* () {
    const temporary = yield* fs.makeTempDirectoryScoped({ prefix: "office-access-" });
    const requests: Array<Request> = [];
    const problems: Array<string> = [];

    for (const item of selection.packages) {
      const name = item.entry.name;

      if (item.kind === "remote" || (item.kind === "built-in" && !(yield* builtinDeclares(name)))) {
        continue;
      }
      let dir = item.dir;

      if (item.kind === "built-in") {
        dir = join(temporary, "packages", name);
        yield* unpack(name, dir);
      }

      const json = yield* readPackageJson(dir, name, item.kind);

      // A package.json that names an access declaration but doesn't read is no proof the package
      // needs no access: it stops setup. One without the field is sync's to report.
      if (Result.isFailure(json)) {
        if (yield* namesAccess(dir)) {
          problems.push(`package ${name}: its access declaration can't be read: ${json.failure.join("; ")}`);
        }
        continue;
      }

      if (json.success.access === undefined) {
        continue;
      }
      requests.push({ owner: name, module: join(dir, json.success.access), settings: item.entry.settings ?? {} });
    }

    if (requests.length === 0) {
      return { sources: [], problems };
    }
    yield* fs.writeFileString(join(temporary, "input"), JSON.stringify(requests));
    const status = yield* runEvaluator(["--package-access", temporary]);

    if (status !== 0) {
      return yield* new OfficeError({ message: `the access evaluator exited ${status}` });
    }
    const answers = decode(Schema.fromJsonString(Schema.Array(Answer)), yield* fs.readFileString(join(temporary, "output")), openDecodeOptions);

    if (Result.isFailure(answers)) {
      return yield* new OfficeError({ message: `the access evaluator's answer doesn't read: ${answers.failure.join("; ")}` });
    }
    const sources: Array<DeclaredAccess> = [];

    for (const answer of answers.success) {
      if ("error" in answer) {
        problems.push(`package ${answer.owner}: its access declaration ${answer.error}`);
      } else {
        sources.push(...answer.sources.map(source => ({ owner: answer.owner, ...source })));
      }
    }

    return { sources, problems };
  }));
}, Effect.catchTag("PlatformError", error => Effect.fail(new OfficeError({ message: error.message }))));

const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);

/** Runs one declaration with its package's settings: what it returned, or why it failed. */
const answerOf = ({ owner, module, settings }: Request) => Effect.gen(function* () {
  const loaded: unknown = yield* Effect.tryPromise({ try: () => import(module), catch: messageOf });
  const declared = sdkDefault(loaded, accessWithSdk);

  if (declared === undefined) {
    return yield* Effect.fail("must be the result of Package.access from @office/sdk");
  }
  const sources = decode(Sources, yield* Effect.try({ try: () => declared(structuredClone(settings)), catch: messageOf }));

  if (Result.isFailure(sources)) {
    return yield* Effect.fail(`must return a list of { name, url, access: "read" | "read-write" }: ${sources.failure.join("; ")}`);
  }

  return { owner, sources: sources.success };
}).pipe(Effect.catch(error => Effect.succeed({ owner, error: `failed: ${error}` })));

/** The evaluator: runs each declaration with its package's settings, writing what each returned or why it failed. */
export const evaluateAccess = Effect.fn("access.evaluateAccess")(function* (temporary: string) {
  const fs = yield* FileSystem.FileSystem;
  const read = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Array(Request)))(yield* fs.readFileString(join(temporary, "input")));

  if (Result.isFailure(read)) {
    return yield* new OfficeError({ message: `the access evaluator's input doesn't read: ${read.failure.message}` });
  }
  yield* registerSdk;
  const answers: Array<Answer> = [];

  for (const request of read.success) {
    answers.push(yield* answerOf(request));
  }

  yield* fs.writeFileString(join(temporary, "output"), JSON.stringify(answers));
}, Effect.catchTag("PlatformError", error => Effect.fail(new OfficeError({ message: error.message }))));
