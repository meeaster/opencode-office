// What the CLI's code needs of tracing whether or not OFFICE_TRACE is set (`traced.ts` reads it,
// `tracing.ts` installs the tracer).
import { basename } from "node:path";
import { type Config, ConfigProvider, Context, Effect, Layer } from "effect";
import { type ChildProcess, ChildProcessSpawner } from "effect/process";
import { redactUrl } from "../../sdk/redact-url.ts";

export type TraceTarget = { readonly kind: "file"; readonly path: string } | { readonly kind: "otlp"; readonly url: string };

/** The `traceparent` (W3C) a child `office` process makes its root span a child of. */
export const parentVariable = "OFFICE_TRACEPARENT";

type Spawn = ChildProcessSpawner.ChildProcessSpawner["Service"]["spawn"];

/** What a process that exports its spans offers the code it runs; undefined in one that doesn't. */
export const ActiveTrace = Context.Reference<{ readonly flush: Effect.Effect<void>; readonly spawn: (spawn: Spawn, command: ChildProcess.Command) => ReturnType<Spawn> } | undefined>("office/ActiveTrace", { defaultValue: () => undefined });

/**
 * The platform's spawner, each child a span while the process traces. It sits under every layer
 * that captures the spawner when it is built, so their children are spans too.
 */
export const traceableSpawner = Layer.effect(ChildProcessSpawner.ChildProcessSpawner, Effect.gen(function* () {
  const { spawn } = yield* ChildProcessSpawner.ChildProcessSpawner;

  return ChildProcessSpawner.make(command => Effect.flatMap(ActiveTrace, active => active === undefined ? spawn(command) : active.spawn(spawn, command)));
}));

/**
 * Ends the open spans at once, for code that kills this process outside any fiber, where no
 * Effect can run: a file tracer sets it, as it writes each line synchronously.
 */
export const signalDeath = { endSpans: (): void => {} };

/** Ends the spans still open and sends what the exporter holds, before the process ends itself. */
export const flushTrace = Effect.flatMap(ActiveTrace, active => active?.flush ?? Effect.void);

/** What a span says about a program it runs: its name and first two arguments, a URL's credentials and a redacted word hidden; never the rest or its environment. */
export function runAttributes(command: string, args: readonly unknown[]): Record<string, string> {
  return { "process.command": basename(command), "process.args": args.slice(0, 2).map(word => typeof word === "string" ? redactUrl(word) : "<redacted>").join(" ") };
}

/**
 * `config` read from the environment as it is now. The tracing variables are read before the
 * worker flags restore the caller's environment, so not through the default provider, which
 * copies the environment once, on first use.
 */
export const freshEnv = <A>(config: Config.Config<A>) => Effect.suspend(() => config.pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv()), Effect.orDie));
