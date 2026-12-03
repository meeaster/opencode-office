// The tracer OFFICE_TRACE installs for one process; `trace.ts` loads this module only when it is set.
import { openSync, writeSync } from "node:fs";
import { Cause, Clock, Effect, Exit, Layer, Option, Tracer } from "effect";
import * as OtlpExporter from "effect/observability/OtlpExporter";
import * as OtlpSerialization from "effect/observability/OtlpSerialization";
import * as OtlpTracer from "effect/observability/OtlpTracer";
import type { ChildProcessSpawner } from "effect/process";
import { ChildProcess } from "effect/process";
import { redactUrl } from "../../sdk/redact-url.ts";
import { OfficeError } from "../office.ts";
import { build } from "../tool.ts";
import { traceParent, traceParentVariable } from "./env.ts";
import { ActiveTrace, runAttributes, signalDeath } from "./trace.ts";
import type { TraceTarget } from "./trace.ts";

/** Which of a command's processes this is: the one the user started, or a worker it started. */
export function processRole(argv: ReadonlyArray<string>): "first" | "reader" | "admission" | "access" {
  if (argv[0] === "--package-reader") {
    return "reader";
  }

  if (argv[0] === "--package-admission") {
    return "admission";
  }

  return argv[0] === "--package-access" ? "access" : "first";
}

/** The word that says what the process does (`sync`, `--full-sync`, a package command), never its arguments. */
export function processCommand(argv: ReadonlyArray<string>): string {
  const rest = argv[0] === "--package-reader" ? argv.slice(2) : argv[0]?.startsWith("--package-") ? [] : argv;
  const words = rest[0] === "--office" ? rest.slice(2) : rest;

  return words[0] ?? "";
}

/** The span a `traceparent` names, when it is one. */
export function parentSpan(traceparent: string | undefined): Tracer.ExternalSpan | undefined {
  const parts = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/.exec(traceparent ?? "");

  return parts === null ? undefined : Tracer.externalSpan({ traceId: parts[1], spanId: parts[2] });
}

/** What a span says about a process it runs (`runAttributes`); a pipeline by its first command. */
export function processAttributes(command: ChildProcess.Command): Record<string, string> {
  return command._tag === "PipedCommand" ? processAttributes(command.left) : runAttributes(command.command, command.args);
}

type Ended = Extract<Tracer.SpanStatus, { _tag: "Ended" }>;

const reason = (error: unknown) => ({
  tag: error instanceof Object && "_tag" in error && typeof error._tag === "string" ? error._tag : error instanceof Error ? error.name : "Unknown",
  message: redactUrl(error instanceof Error || (error instanceof Object && "message" in error && typeof error.message === "string") ? String(Reflect.get(error, "message")) : String(error)),
});

/** How an ended span came out, with the failure's tag and message for a failure. */
export function outcome(exit: Exit.Exit<unknown, unknown>) {
  if (Exit.isSuccess(exit)) {
    return { status: "ok" as const };
  }

  if (Cause.hasInterruptsOnly(exit.cause)) {
    return { status: "interrupted" as const };
  }
  const first = exit.cause.reasons.find(each => Cause.isFailReason(each) || Cause.isDieReason(each));

  return { status: "failed" as const, error: first === undefined ? undefined : reason(Cause.isFailReason(first) ? first.error : Cause.isDieReason(first) ? first.defect : undefined) };
}

const attributeValue = (value: unknown) => typeof value === "string" ? redactUrl(value) : typeof value === "number" || typeof value === "boolean" ? value : String(value);

/** One JSON line for an ended span: times in epoch milliseconds, with microseconds. */
export function spanLine(span: Tracer.Span, status: Ended, process: { pid: number; role: string }): string {
  return JSON.stringify({
    name: span.name,
    traceId: span.traceId,
    spanId: span.spanId,
    parentSpanId: Option.getOrNull(Option.map(span.parent, parent => parent.spanId)),
    startMs: Number(status.startTime / 1000n) / 1000,
    durationMs: Number((status.endTime - status.startTime) / 1000n) / 1000,
    ...outcome(status.exit),
    attributes: Object.fromEntries([...span.attributes].map(([key, value]) => [key, attributeValue(value)])),
    pid: process.pid,
    role: process.role,
  });
}

/**
 * `inner`'s spans, `ended` told of each as it ends; `endOpen` ends the ones still open, as
 * interrupted, for a process that ends before they do.
 */
function tracking(inner: Tracer.Tracer, ended: (span: Tracer.Span, status: Ended) => void) {
  const open = new Set<Tracer.Span>();

  const tracer = Tracer.make({
    span(options) {
      const span = inner.span(options);
      const end = span.end.bind(span);

      open.add(span);
      span.end = (endTime, exit) => {
        if (!open.delete(span)) {
          return;
        }
        end(endTime, exit);

        if (span.status._tag === "Ended") {
          ended(span, span.status);
        }
      };

      return span;
    },
  });

  const endOpen = (now: bigint) => {
    for (const span of [...open].reverse()) {
      span.attribute("office.processExited", true);
      span.end(now, Exit.interrupt());
    }
  };

  return { tracer, endOpen };
}

/**
 * `command` with `span` as the parent of the trace of any `office` it starts, directly or through
 * another program; a command given an exact environment keeps it.
 */
export function underSpan(command: ChildProcess.Command, span: Tracer.Span): ChildProcess.Command {
  if (command._tag === "PipedCommand") {
    return command;
  }
  const { env, extendEnv } = command.options;

  if (env !== undefined && extendEnv !== true) {
    return command;
  }

  return ChildProcess.make(command.command, command.args, { ...command.options, env: { ...env, [traceParentVariable]: `00-${span.traceId}-${span.spanId}-01` }, extendEnv: true });
}

/** `command` run by `spawn`, a span from its start to its exit under the span that started it. */
const tracedSpawn = (spawn: ChildProcessSpawner.ChildProcessSpawner["Service"]["spawn"], command: ChildProcess.Command, tracer: Tracer.Tracer) => Effect.gen(function* () {
  const clock = yield* Clock.Clock;
  const span = yield* Effect.makeSpan("process.run", { attributes: processAttributes(command), kind: "client" }).pipe(Effect.withTracer(tracer));
  const end = (exit: Exit.Exit<unknown, unknown>) => Effect.sync(() => span.end(clock.currentTimeNanosUnsafe(), exit));
  const handle = yield* spawn(underSpan(command, span)).pipe(Effect.onError(cause => end(Exit.failCause(cause))));

  yield* Effect.addFinalizer(end);
  yield* handle.exitCode.pipe(Effect.exit, Effect.flatMap(end), Effect.forkScoped);

  return handle;
});

/** The tracer that appends each ended span to the file at `path`, one `write` per line on a descriptor opened for appending, so processes writing at once don't interleave. */
const fileTracer = (path: string, process: { pid: number; role: string }) => Effect.gen(function* () {
  // A span ends synchronously, and a process.exit gives no time for anything else, so the line is
  // written with Node's synchronous write.
  const fd = yield* Effect.try({ try: () => openSync(path, "a"), catch: error => new OfficeError({ message: `OFFICE_TRACE: ${error instanceof Error ? error.message : String(error)}` }) });

  return tracking(Tracer.make({ span: options => new Tracer.NativeSpan(options) }), (span, status) => {
    writeSync(fd, `${spanLine(span, status, process)}\n`);
  });
});

/** `program`, every span it makes exported to `target`, all inside one span for this process. */
export const withTracing = <A, E, R>(target: TraceTarget, program: Effect.Effect<A, E, R>) => Effect.gen(function* () {
  const argv = globalThis.process.argv.slice(2);
  const pid = globalThis.process.pid;
  const role = processRole(argv);
  const clock = yield* Clock.Clock;
  const parent = parentSpan(yield* traceParent);
  // When the process started, so a reader can tell its startup from the work the span covers.
  const attributes = { "office.role": role, "office.pid": pid, "office.command": processCommand(argv), "office.processStartMs": Math.round(performance.timeOrigin * 1000) / 1000 };

  // The platform's spawner (`traceableSpawner`) hands each child to `spawn` here.
  const run = (tracer: Tracer.Tracer, flush: Effect.Effect<void>) => program.pipe(
    Effect.withSpan("office", parent === undefined ? { attributes, root: true } : { attributes, parent }),
    Effect.provideService(ActiveTrace, { flush, spawn: (spawn, command) => tracedSpawn(spawn, command, tracer) }),
    Effect.withTracer(tracer),
  );

  if (target.kind === "file") {
    const { tracer, endOpen } = yield* fileTracer(target.path, { pid, role });
    const endNow = () => endOpen(clock.currentTimeNanosUnsafe());

    // Every way out of the process but a signal it doesn't answer passes here; git's fallback,
    // which ends the process by such a signal, calls `signalDeath` first.
    globalThis.process.once("exit", endNow);
    signalDeath.endSpans = endNow;

    return yield* run(tracer, Effect.sync(endNow));
  }

  return yield* Effect.scoped(Effect.gen(function* () {
    const otlp = yield* OtlpTracer.make({
      url: `${target.url}/v1/traces`,
      resource: { serviceName: "office", serviceVersion: (yield* build()).version, attributes },
      shutdownTimeout: "5 seconds",
    });
    const flusher = yield* OtlpExporter.Flusher;
    const { tracer, endOpen } = tracking(otlp, () => {});
    const flush = Effect.sync(() => endOpen(clock.currentTimeNanosUnsafe())).pipe(Effect.andThen(flusher.flush), Effect.timeoutOption("5 seconds"), Effect.asVoid, Effect.withTracerEnabled(false));

    return yield* run(tracer, flush);
  })).pipe(Effect.provide(Layer.merge(OtlpExporter.layerFlusher, OtlpSerialization.layerJson)));
});
