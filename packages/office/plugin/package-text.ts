// What the office's packages add to every session (a definition's `session`), as `office
// instructions --packages` prints it: the plugin asks the `office` on the server's PATH once per
// session, so the text reflects the settings the last sync applied and files as they are then.
// The plugin never loads another package's code itself. OpenCode gives a plugin no platform
// services, so the process is Node's, inside a named Effect.
import { spawn } from "node:child_process";
import { Effect, Schema } from "effect";

/** `office` couldn't be started. */
export class PackageTextError extends Schema.TaggedError<PackageTextError>()("PackageTextError", {
  message: Schema.String,
}) {}

type Finished = { text: string; errors: string; status: number | null };

const errorCode = (error: unknown) => error instanceof Error && "code" in error ? error.code : undefined;

/** Runs `office --office <office> instructions --packages`; undefined when there is no `office` on PATH. Killed if interrupted. */
const runOffice = (office: string) => Effect.callback<Finished | undefined, PackageTextError>(resume => {
  const child = spawn("office", ["--office", office, "instructions", "--packages"], { cwd: office, stdio: ["ignore", "pipe", "pipe"] });
  let text = "";
  let errors = "";

  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { text += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { errors += chunk; });
  child.on("error", error => resume(errorCode(error) === "ENOENT" ? Effect.succeed(undefined) : Effect.fail(new PackageTextError({ message: `office instructions --packages: ${error.message}` }))));
  child.on("close", status => resume(Effect.succeed({ text, errors, status })));

  return Effect.sync(() => void child.kill());
});

/** The packages' session text for the office at `office`, or "" when there is none or it can't be read (logged). */
export const packageText = Effect.fn("office.packageText")(function* (office: string) {
  const finished = yield* runOffice(office);

  if (finished === undefined) {
    yield* Effect.logError("office plugin: no office on PATH, so sessions get no package text");

    return "";
  }

  if (finished.errors.trim()) yield* Effect.logError(`office plugin: office instructions --packages: ${finished.errors.trim()}`);

  return finished.status === 0 ? finished.text.trim() : "";
});
