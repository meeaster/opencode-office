// The plugin's calls of the office CLI: the `office` on the server's PATH, as the owner runs it,
// for the office the plugin serves. OpenCode gives a plugin no platform services, so the process is
// Node's, inside a named Effect.
import { spawn } from "node:child_process";
import { Effect, Schema } from "effect";

/** `office` couldn't be started. */
export class OfficeCommandError extends Schema.TaggedError<OfficeCommandError>()("OfficeCommandError", {
  message: Schema.String,
}) {}

export type Finished = { readonly stdout: string; readonly stderr: string; readonly status: number | null };

const errorCode = (error: unknown) => error instanceof Error && "code" in error ? error.code : undefined;

/** Runs `office --office <office> <words>` in `office`; undefined when there is no `office` on PATH. Killed if interrupted. */
export const runOffice = (office: string, words: ReadonlyArray<string>) => Effect.callback<Finished | undefined, OfficeCommandError>(resume => {
  const child = spawn("office", ["--office", office, ...words], { cwd: office, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";

  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  child.on("error", error => resume(errorCode(error) === "ENOENT" ? Effect.succeed(undefined) : Effect.fail(new OfficeCommandError({ message: `office ${words.join(" ")}: ${error.message}` }))));
  child.on("close", status => resume(Effect.succeed({ stdout, stderr, status })));

  return Effect.sync(() => void child.kill());
});
