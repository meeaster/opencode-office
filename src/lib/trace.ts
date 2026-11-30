// What the CLI's code needs of tracing whether or not OFFICE_TRACE is set (`traced.ts` reads it,
// `tracing.ts` installs the tracer).
import { basename } from "node:path";
import { type Config, ConfigProvider, Context, Effect } from "effect";
import { redactUrl } from "../../sdk/redact-url.ts";

export type TraceTarget = { readonly kind: "file"; readonly path: string } | { readonly kind: "otlp"; readonly url: string };

/** The `traceparent` (W3C) a child `office` process makes its root span a child of. */
export const parentVariable = "OFFICE_TRACEPARENT";

/** What a process that exports its spans offers the code it runs; undefined in one that doesn't. */
export const ActiveTrace = Context.Reference<{ readonly flush: Effect.Effect<void> } | undefined>("office/ActiveTrace", { defaultValue: () => undefined });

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
