// Exporting the CLI's spans, chosen by OFFICE_TRACE: an absolute file path gets one JSON line per
// ended span, an http(s) URL gets OTLP. Unset, nothing more loads and no tracer is installed; set,
// `tracing.ts` installs one for the process.
import { Config, Effect, Option } from "effect";
import { OfficeError } from "../office.ts";
import { freshEnv, type TraceTarget } from "./trace.ts";

/** Where OFFICE_TRACE's `value` sends spans, or undefined when it names neither. */
export function traceTarget(value: string): TraceTarget | undefined {
  if (/^https?:\/\//i.test(value)) return URL.canParse(value) ? { kind: "otlp", url: value.replace(/\/+$/, "") } : undefined;

  return value.startsWith("/") ? { kind: "file", path: value } : undefined;
}

const traceValue = freshEnv(Config.option(Config.String("OFFICE_TRACE")));

/** `program`, its spans exported where OFFICE_TRACE says, in one span for the process. */
export const traced = <A, E, R>(program: Effect.Effect<A, E, R>) => Effect.gen(function* () {
  // Config's first read costs a few milliseconds, and `office --version` reads nothing else
  // through it, so an unset variable is passed over before Config is asked.
  if (!(yield* Effect.sync(() => "OFFICE_TRACE" in process.env))) return yield* program;
  const value = yield* traceValue;

  if (Option.isNone(value)) return yield* program;
  const target = traceTarget(value.value);

  if (target === undefined) return yield* new OfficeError({ message: "OFFICE_TRACE is neither an absolute file path nor an http:// or https:// URL" });
  const { withTracing } = yield* Effect.promise(() => import("./tracing.ts"));

  return yield* withTracing(target, program);
});
