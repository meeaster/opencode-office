import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import { Effect, Exit, Result, Schema } from "effect";
import { Agent, Model, Tool } from "@opencode/plugin/effect";
import type { Host } from "./index.ts";
import { execution, finish, request } from "./tracker.ts";
import type { Tracker } from "./tracker.ts";
import type { WorkflowError } from "./store.ts";
import { problem } from "./store.ts";

type Config = Schema.JsonObject;
type Work = { role: string; prompt: string; output?: Schema.Codec<Schema.Json>; data?: unknown };
type Job = { id: string };

export async function mapJobs<T extends Job, A>(items: ReadonlyArray<T>, options: { concurrency: number; run: (item: T) => Promise<A> }) {
  const { concurrency, run } = options;

  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 32) {
    throw new Error("concurrency must be an integer from 1 to 32");
  }
  if (items.some(item => typeof item.id !== "string" || !item.id.trim()) || new Set(items.map(item => item.id)).size !== items.length) {
    throw new Error("each item needs a unique nonempty id");
  }
  const rows = await Effect.runPromise(Effect.forEach(items, item => Effect.tryPromise({
    try: async () => {
      const value = await run(item);

      if (value && typeof value === "object" && "id" in value && value.id !== item.id) {
        throw new Error("result ID does not match input");
      }
      return value;
    },
    catch: problem,
  }).pipe(Effect.match({
    onSuccess: value => value === undefined || value === null
      ? { id: item.id, ok: false as const, error: "missing result" }
      : { id: item.id, ok: true as const, value },
    onFailure: error => ({ id: item.id, ok: false as const, error: error.message }),
  })), { concurrency }));
  const failures = rows.filter(row => !row.ok);

  return { complete: failures.length === 0, rows, failures };
}

type Context = {
  config: Config;
  directory: string;
  signal: AbortSignal;
  generate: (work: Work) => Promise<Schema.Json>;
  agent: (work: Work) => Promise<Schema.Json>;
  map: typeof mapJobs;
};

const codec = Schema.declare((value): value is Schema.Codec<Schema.Json> => Schema.isSchema(value));
const definition = Schema.Struct({
  description: Schema.NonEmptyString,
  input: codec,
  output: codec,
  execute: Schema.declare((value): value is (input: unknown, ctx: Context) => Schema.Json | Promise<Schema.Json> => typeof value === "function"),
});

export type Operation = { owner: string; directory: string; name: string; spec: typeof definition.Type };

export const discover = Effect.fn("workflows.tools")(function* (root: string) {
  const files = yield* Effect.try({
    try: () => {
      if (!existsSync(root)) {
        return [];
      }
      return readdirSync(root, { withFileTypes: true }).flatMap(entry => {
        const owner = entry.name;
        const directory = join(root, owner);
        const dir = join(directory, "tools");

        if (!entry.isDirectory() || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(owner) || !existsSync(join(directory, "skill/SKILL.md")) || !existsSync(dir)) {
          return [];
        }
        return readdirSync(dir).flatMap(file => {
          const match = /^([a-z][a-z0-9-]*)\.(?:ts|js)$/.exec(file);

          if (!match) {
            return [];
          }
          const name = `wf_${owner.replaceAll("-", "_")}__${match[1].replaceAll("-", "_")}`;

          return [{ owner, directory, name, path: join(dir, file) }];
        });
      });
    },
    catch: problem,
  });
  const ops = new Map<string, Operation>();

  for (const file of files) {
    yield* Effect.tryPromise({
      try: async () => {
        // Like OpenCode's Bun loader, invalidate the ESM entry too; query strings can reuse old code.
        const modules = createRequire(file.path).cache;

        delete modules[file.path];
        const mod: unknown = await import(file.path);
        const spec = Schema.decodeUnknownSync(Schema.Struct({ default: definition }))(mod).default;

        if (file.name.length > 64 || ops.has(file.name)) {
          throw new Error(`duplicate or too long: ${file.name}`);
        }
        ops.set(file.name, { ...file, spec });
      },
      catch: problem,
    }).pipe(Effect.catch(error => Effect.logError(`${file.path}: ${error.message}`)));
  }
  return ops;
});

const configSchema = Schema.fromJsonString(Schema.JsonObject);
const roles = Schema.Record(Schema.String, Schema.Union([Schema.NonEmptyString, Schema.NonEmptyArray(Schema.NonEmptyString)]));

export function configuration(directory: string) {
  const path = join(directory, "config.json");

  return existsSync(path) ? Schema.decodeUnknownSync(configSchema)(readFileSync(path, "utf8")) : {};
}

const select = Effect.fn("workflows.select")(function* (ctx: Host, config: Config, role: string) {
  const mapping = yield* Schema.decodeUnknownEffect(roles)(config.models);
  const choice = Object.hasOwn(mapping, role) ? mapping[role] : undefined;

  if (!choice) {
    return yield* problem(`missing config.json models.${role}`);
  }
  const available = yield* ctx.model.list();

  for (const entry of typeof choice === "string" ? [choice] : choice) {
    const ref = yield* Effect.try({ try: () => Model.Ref.parse(entry), catch: problem });

    if (available.data.some(m => m.providerID === ref.providerID && m.id === ref.id && (!ref.variant || m.variants.some(v => v.id === ref.variant)))) {
      return ref;
    }
  }
  return yield* problem(`no available model for role ${role}`);
});

function instruction(work: Work) {
  const format = work.output ? `\nReply only with JSON matching: ${JSON.stringify(Schema.toJsonSchemaDocument(work.output).schema)}` : "";
  const data = work.data === undefined ? "" : `\nData: ${JSON.stringify(work.data)}`;

  return work.prompt + format + data;
}

export type Binding = { tracker: Tracker; config: Result.Result<Config, WorkflowError>; changed: () => void; bind: (id: string) => void };

const infer = Effect.fn("workflows.infer")(function* (ctx: Host, binding: Binding, callId: string, work: Work, agent: boolean) {
  const { tracker, config } = binding;
  const model = yield* select(ctx, yield* Effect.fromResult(config), work.role);
  const prompt = yield* Effect.try({ try: () => instruction(work), catch: problem });
  const run = tracker.run;

  if (run.root.status !== "running") {
    return yield* problem("workflow ended");
  }

  return yield* Effect.acquireUseRelease(
    ctx.session.create({ model, title: `Workflow ${run.workflow}: ${work.role}`, agent: agent ? Agent.ID.make("explore") : undefined }),
    session => Effect.gen(function* () {
      const sessionID = session.id;
      const start = Date.now();
      const owner = agent ? tracker.child(run.root, sessionID, start) : execution(sessionID, start, run.root, { role: work.role, callId });

      owner.parentToolCallId = callId;
      owner.role = work.role;
      if (!agent) {
        run.executions.push(owner);
      }
      binding.bind(sessionID);
      const text = agent ? Effect.gen(function* () {
        yield* ctx.session.prompt({ sessionID, text: prompt });
        yield* ctx.session.wait({ sessionID });
        const messages = yield* ctx.session.context({ sessionID });
        const last = messages.findLast(m => m.type === "assistant");
        const reply = last?.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n");

        if (!reply || owner.status === "failed" || owner.status === "interrupted") {
          return yield* problem("worker did not return a complete answer");
        }
        return reply;
      }) : Effect.gen(function* () {
        const row = request(owner, start, "generate", null, model);

        run.requests.push(row);
        const result = yield* ctx.session.generate({ sessionID, prompt }).pipe(Effect.onExit(exit => Effect.sync(() => {
          if (Exit.isFailure(exit)) {
            run.gaps.add("Missing generation usage");
            finish(row, "failed", Date.now());
          }
        })));

        row.tokens = result.tokens;
        row.cost = result.cost;
        finish(row, "completed", Date.now());
        return result.text;
      });

      return yield* text.pipe(
        Effect.timeout(agent ? "5 minutes" : "90 seconds"),
        Effect.flatMap(answer => Effect.try({
          try: () => work.output ? Schema.decodeUnknownSync(work.output)(JSON.parse(answer), { onExcessProperty: "error" }) : answer,
          catch: problem,
        })),
        Effect.onExit(exit => Effect.sync(() => {
          finish(owner, Exit.isSuccess(exit) ? "completed" : "failed", Date.now());
          binding.changed();
        })),
      );
    }),
    session => ctx.session.remove({ sessionID: session.id }).pipe(Effect.catch(error => Effect.logError(problem(error).message))),
  );
});

export function operation(ctx: Host, op: Operation, active: (session: string) => Binding | undefined) {
  const { spec, name, owner, directory } = op;

  return {
    name, description: spec.description, input: spec.input, output: spec.output, options: { codemode: false },
    execute: (input: unknown, caller: Tool.Context) => Effect.tryPromise({
      try: async signal => {
        const binding = active(caller.sessionID);

        if (!binding || binding.tracker.run.workflow !== owner || binding.tracker.run.root.status !== "running") {
          throw new Error("inactive workflow");
        }
        if (Result.isFailure(binding.config)) {
          throw binding.config.failure;
        }
        const invoke = (work: Work, agent: boolean) => Effect.runPromise(infer(ctx, binding, caller.id, work, agent), { signal });
        const context = {
          config: binding.config.success, directory, signal, map: mapJobs,
          generate: (work: Work) => invoke(work, false),
          agent: (work: Work) => invoke(work, true),
        };
        const value = await spec.execute(input, context);
        const output = Schema.decodeUnknownSync(spec.output)(value, { onExcessProperty: "error" });

        return { output, content: JSON.stringify(output) };
      },
      catch: error => new Tool.Error({ message: problem(error).message }),
    }),
  };
}