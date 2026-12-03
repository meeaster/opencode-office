// Exporting the CLI's spans, chosen by OFFICE_TRACE (`env.ts`). Unset, nothing more loads and no
// tracer is installed; set, `tracing.ts` installs one for the process.
import { Effect, Option } from "effect";
import { trace, traceRequested } from "./env.ts";

/** `program`, its spans exported where OFFICE_TRACE says, in one span for the process. */
export const traced = <A, E, R>(program: Effect.Effect<A, E, R>) => Effect.gen(function* () {
  if (!(yield* traceRequested)) {
    return yield* program;
  }
  const target = yield* trace;

  if (Option.isNone(target)) {
    return yield* program;
  }
  const { withTracing } = yield* Effect.promise(() => import("./tracing.ts"));

  return yield* withTracing(target.value, program);
});
