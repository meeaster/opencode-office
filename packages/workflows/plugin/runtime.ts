import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { Effect, Option, Result, Schema, Stream } from "effect";
import type { SessionContext } from "@opencode/plugin/effect/session";
import type { Host } from "./index.ts";
import type { Run, Book } from "./metrics.ts";
import { configuration, discover, operation } from "./operations.ts";
import type { Binding, Operation } from "./operations.ts";
import { execution, finish, followed, Tracker } from "./tracker.ts";
import type { Observation } from "./tracker.ts";
import { loadPrices, problem, revision, save } from "./store.ts";

const skillInput = Schema.decodeUnknownOption(Schema.Struct({ id: Schema.String }));
const skillOutput = Schema.decodeUnknownOption(Schema.Struct({ directory: Schema.String }));
const workerOutput = Schema.decodeUnknownOption(Schema.Struct({ sessionID: Schema.String }));
const workerInput = Schema.decodeUnknownOption(Schema.Struct({ description: Schema.String }));

const report = (error: unknown) => Effect.logError(problem(error).message);
const safely = (fn: () => void) => Effect.try({ try: fn, catch: problem }).pipe(Effect.catch(error => Effect.logError(error.message)));

function start(root: string, workflow: string, sessionId: string, changed: (dir: string, run: Run) => () => void, bindings: Map<string, Binding>) {
  const dir = join(root, workflow);
  const owner = execution(sessionId, Date.now());
  const run: Run = {
    runId: randomUUID(), workflow, revision: revision(dir), root: owner, executions: [owner],
    requests: [], tools: [], compactions: [], gaps: new Set(),
  };
  const tracker = new Tracker(run);
  const config = Result.try({ try: () => configuration(dir), catch: problem });
  const binding: Binding = {
    tracker, config, changed: changed(dir, run),
    bind: id => bindings.set(id, binding),
  };

  binding.bind(sessionId);
  return binding;
}

export const runtime = Effect.fn("workflows.runtime")(function* (ctx: Host, root: string, entry: (id: string) => string | undefined) {
  // The step that calls skill starts before its owner is known and ends after activation.
  const starting = new Map<string, Extract<Observation, { type: "session.step.started" }>>();
  const bindings = new Map<string, Binding>();
  const active = (session: string) => {
    const binding = bindings.get(session);

    return binding?.tracker.run.root.sessionId === session ? binding : undefined;
  };
  const scope = yield* Effect.scope;
  const prices = yield* Effect.cachedWithTTL(loadPrices, "1 hour");
  const runSync = Effect.runSyncWith(yield* Effect.context<never>());
  const writer = (dir: string, run: Run) => {
    let book: Book | undefined;
    let requested = false;
    const persist = () => safely(() => save(dir, run, book));

    return () => {
      runSync(persist());
      if (!requested && run.requests.some(row => row.tokens && !row.cost)) {
        requested = true;
        runSync(prices.pipe(
          Effect.tap(value => {
            book = value;
            return persist();
          }),
          Effect.catch(report),
          Effect.forkIn(scope, { startImmediately: true }),
        ));
      }
    };
  };
  const close = (binding: Binding) => {
    const { tracker } = binding;

    if (tracker.run.root.status === "running") {
      tracker.stop("interrupted", Date.now());
    }
    for (const [id, current] of bindings) {
      if (current === binding) {
        bindings.delete(id);
      }
    }
    binding.changed();
  };

  yield* Effect.addFinalizer(() => safely(() => {
    for (const binding of new Set(bindings.values())) {
      close(binding);
    }
  }));

  let ops = yield* discover(root).pipe(Effect.catch(error => report(error).pipe(Effect.as(new Map<string, Operation>()))));
  const owned = new Set<string>();

  yield* ctx.tool.transform(editor => {
    owned.clear();
    for (const op of ops.values()) {
      if (editor.get(op.name)) {
        runSync(Effect.logError(`workflows: conflicting tool ${op.name}`));
        continue;
      }
      editor.add(operation(ctx, op, active));
      owned.add(op.name);
    }
  });
  const filter = ({ sessionID, tools }: SessionContext, primary: boolean) => Effect.sync(() => {
    const owner = primary ? active(sessionID)?.tracker.run.workflow : undefined;

    for (const name of owned) {
      if (!owner || ops.get(name)?.owner !== owner) {
        delete tools[name];
      }
    }
  });

  yield* ctx.session.hook("context", event => filter(event, true));
  yield* ctx.session.hook("compaction", event => filter(event, false));
  yield* ctx.session.hook("generate", event => filter(event, false));
  yield* ctx.session.hook("prompt", ({ sessionID, prompt }) => Effect.gen(function* () {
    if (prompt.skills?.length) {
      // The first prompt at a location can precede the first skill transform.
      yield* ctx.skill.list().pipe(Effect.catch(report));
    }
    yield* safely(() => {
      const previous = active(sessionID);

      if (previous) {
        close(previous);
      }
      const attached = prompt.skills?.find(skill => entry(skill.id));

      if (attached && !bindings.has(sessionID)) {
        start(root, attached.id, sessionID, writer, bindings).changed();
      }
    });
  }));
  yield* ctx.session.hook("model.request", ({ sessionID, kind, model }) => Effect.sync(() => {
    const tracker = bindings.get(sessionID)?.tracker;

    if (!tracker) {
      return;
    }
    if (kind === "title") {
      tracker.run.gaps.add("Title usage not exposed");
    }
    if (kind === "generate") {
      const owner = tracker.run.executions.find(item => item.sessionId === sessionID && item.type === "generation");
      const row = owner && tracker.run.requests.find(item => item.executionId === owner.id);

      if (row) {
        row.model = model;
      } else {
        tracker.run.gaps.add("Untracked external generation");
      }
    }
  }));
  yield* ctx.session.hook("experimental.idle", ({ sessionID, background }) => Effect.sync(() => {
    const pending = bindings.get(sessionID)?.tracker.pending;

    if (background.length) {
      pending?.add(sessionID);
    } else {
      pending?.delete(sessionID);
    }
  }));

  yield* ctx.tool.hook("execute.before", e => safely(() => {
    const tracker = bindings.get(e.sessionID)?.tracker;
    const owner = tracker?.sessions.get(e.sessionID);

    if (tracker && owner) {
      tracker.tool(owner, e.id, e.messageID, e.tool, Date.now());
    }
  }));
  yield* ctx.tool.hook("execute.after", e => safely(() => {
    const binding = bindings.get(e.sessionID);
    const tracker = binding?.tracker;
    const call = tracker?.calls.get(e.id);

    if (call && binding && tracker) {
      finish(call, e.status === "completed" ? "completed" : "failed", Date.now());
      if (e.status === "completed") {
        const body = e.result.content;

        call.outputBytes = Buffer.byteLength(typeof body === "string" ? body : JSON.stringify(body ?? []));
        if (e.tool === "subagent") {
          const target = workerOutput(e.result.output);
          const input = workerInput(e.input);
          const parent = tracker.sessions.get(e.sessionID);

          if (Option.isSome(target) && parent) {
            const child = tracker.child(parent, target.value.sessionID, call.start);

            binding.bind(target.value.sessionID);
            child.parentToolCallId ??= e.id;
            if (Option.isSome(input)) {
              const match = /^\[([a-z0-9-]+)\]\s*(.*)/.exec(input.value.description);

              child.role = match?.[1] ?? null;
              child.task = (match?.[2] || input.value.description).slice(0, 120) || null;
            }
          }
        }
      } else {
        call.errorCode = "tool-error";
      }
      binding.changed();
    }
    if (e.tool !== "skill" || e.status !== "completed") {
      return;
    }
    const input = skillInput(e.input);
    const output = skillOutput(e.result.output);

    if (Option.isNone(input) || Option.isNone(output)) {
      return;
    }
    const id = input.value.id;
    const path = entry(id);

    if (!path || dirname(path) !== output.value.directory || binding && !active(e.sessionID)) {
      return;
    }
    if (binding && binding.tracker.run.workflow !== id) {
      close(binding);
    }
    const current = active(e.sessionID) ?? start(root, id, e.sessionID, writer, bindings);
    const initial = starting.get(e.messageID);

    if (initial && initial.data.sessionID === e.sessionID && !current.tracker.steps.has(e.messageID)) {
      current.tracker.run.root.start = Math.min(initial.data.started, current.tracker.run.root.start);
      current.tracker.observe(initial);
      const loaded = current.tracker.tool(current.tracker.run.root, e.id, e.messageID, "skill", initial.created);

      finish(loaded, "completed", Date.now());
      loaded.outputBytes = Buffer.byteLength(JSON.stringify(e.result.content ?? []));
    }
    current.changed();
    const content = e.result.content;
    const text = `Workflow run ID: ${current.tracker.run.runId}. Include this ID in the journal entry.`;

    Object.assign(e.result, { content: typeof content === "string" ? `${content}\n${text}` : [...(content ?? []), { type: "text", text }] });
  }));

  yield* ctx.event.subscribe({ types: followed }).pipe(
    Stream.runForEach(event => safely(() => {
      const session = event.data.sessionID;

      if (event.type === "session.step.started") {
        starting.set(event.data.assistantMessageID, event);
      } else if (event.type === "session.step.ended" || event.type === "session.step.failed") {
        starting.delete(event.data.assistantMessageID);
      } else if (event.type === "session.execution.interrupted" || event.type === "session.deleted") {
        for (const [key, step] of starting) {
          if (step.data.sessionID === session) {
            starting.delete(key);
          }
        }
      }
      if (event.type === "session.created" && event.data.parentID) {
        const parent = bindings.get(event.data.parentID);
        const owner = parent?.tracker.sessions.get(event.data.parentID);

        if (parent && owner) {
          parent.tracker.child(owner, session, event.created);
          parent.bind(session);
        }
      }
      const binding = bindings.get(session);

      if (!binding) {
        return;
      }
      const { tracker } = binding;

      tracker.observe(event);
      if (tracker.run.root.status !== "running") {
        close(binding);
      } else {
        binding.changed();
      }
    })),
    Effect.catch(report),
    Effect.forkScoped({ startImmediately: true }),
  );

  return () => discover(root).pipe(
    Effect.flatMap(next => {
      ops = next;
      return ctx.tool.reload();
    }),
    Effect.catch(report),
  );
});