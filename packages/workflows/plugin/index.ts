import { existsSync, readdirSync, readFileSync, watch } from "node:fs";
import { dirname, join } from "node:path";
import { Effect, Option, Queue, Ref, Result, Schema, Stream } from "effect";
import { Plugin, Skill, Tool } from "@opencode/plugin/effect";
import type { PermissionDomain } from "@opencode/plugin/effect/permission";
import type { SessionDomain } from "@opencode/plugin/effect/session";
import type { SkillDomain } from "@opencode/plugin/effect/skill";
import type { ToolDomain } from "@opencode/plugin/effect/tool";
import { officeRootOf, packageFolderOf } from "@office/core/sdk/applied-settings";
import { runtime } from "./runtime.ts";
import type { Observation, followed } from "./tracker.ts";
import type { ModelDomain } from "@opencode/plugin/effect/model";
import type { Approval } from "../workflow.ts";
import { afterTheRun, folder, parseWorkflow, sharedFolder, skillLocation } from "../workflow.ts";

export const text = [
  "# Workflows",
  "For explicit questions about existing procedures, use `workflow_search` for metadata. For review or editing use `workflow_inspect`; never bypass permission by reading files.",
  "Only run on an explicit request to run a workflow. Load its ID with `skill`, including on resumption after a new user prompt. Load shared workflow/<name> only as directed by the workflow. Chat cannot approve native prompts.",
  "Run it in this session unless the user asks for a subagent or names a model. Then leave the skill unloaded here and start one `general` subagent briefed with the request's inputs to load the ID with `skill`, run it and report the outcome. Pass `model`: the one the user named, else `model` from `workflow_search`, else none.",
  "Use `write-workflow` to create or change a procedure. Follow workflows/AGENTS.md if present.",
].join("\n");

class WorkflowsError extends Schema.TaggedError<WorkflowsError>()("WorkflowsError", { message: Schema.String }) {}

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

const decodeSkill = Schema.decodeUnknownResult(Skill.Info);

const toSkill = (input: unknown) => Result.mapError(decodeSkill(input), error => new WorkflowsError({ message: error.message }));

/** The write-workflow skill from the installed package's SKILL.md. */
const readWriteWorkflow = Effect.fn("workflows.readWriteWorkflow")(function* (path: string) {
  const text = yield* Effect.try({ try: () => readFileSync(path, "utf8"), catch: error => new WorkflowsError({ message: `cannot read ${path}: ${message(error)}` }) });
  const read = parseWorkflow("write-workflow", text);

  if (read.description === undefined) {
    return yield* new WorkflowsError({ message: `${path} needs front matter with a description` });
  }

  return yield* Effect.fromResult(toSkill({ id: read.id, name: read.name, description: read.description, path, content: read.content }));
});

function summary({ id, name, description }: Match): Match {
  return description === undefined ? { id, name } : { id, name, description };
}

type Found = { readonly raw: string; readonly skill: Skill.Info; readonly shared: boolean; readonly approval: Approval; readonly model?: string };

const readWorkflows = Effect.fn("workflows.readWorkflows")(function* (root: string, shared: boolean) {
  const parent = shared ? join(root, sharedFolder) : root;

  if (!existsSync(parent)) {
    return [];
  }
  const ids = yield* Effect.try({ try: () => readdirSync(parent, { withFileTypes: true }), catch: error => new WorkflowsError({ message: `cannot list ${parent}: ${message(error)}` }) });
  const found: Array<Found> = [];

  for (const entry of ids.toSorted((a, b) => a.name.localeCompare(b.name))) {
    if (!shared && entry.name === sharedFolder) {
      continue;
    }
    const { id, directory, file } = skillLocation(entry.name, shared);
    const path = join(root, file);

    if (entry.name.startsWith(".") || !entry.isDirectory() || !existsSync(path)) {
      continue;
    }
    const read = yield* Effect.try({ try: () => readFileSync(path, "utf8"), catch: error => new WorkflowsError({ message: `cannot read ${path}: ${message(error)}` }) }).pipe(
      Effect.map(raw => ({ raw, workflow: parseWorkflow(id, raw) })),
      Effect.flatMap(({ raw, workflow }) => toSkill({ ...summary(workflow), autoinvoke: false, path, content: shared ? workflow.content : workflow.content + afterTheRun(join(root, directory)) }).pipe(
        Result.map(skill => ({ raw, skill, shared, approval: workflow.approval, ...(workflow.model === undefined ? {} : { model: workflow.model }) })),
        Effect.fromResult,
      )),
      Effect.map(Option.some),
      Effect.catch(error => Effect.logError(`workflows plugin: ${error.message}`).pipe(Effect.as(Option.none<Found>()))),
    );

    if (Option.isSome(read)) {

      found.push(read.value);
    }
  }

  return found;
});

const changesUnder = (dir: string, recursive: boolean) => Stream.callback<void, WorkflowsError>(queue => Effect.acquireRelease(
  Effect.try({
    try: () => watch(dir, { recursive }, (_, file) => {
      if (!file || !file.split("/").includes("runs") && !file.endsWith("journal.md")) {
        Queue.offerUnsafe(queue, undefined);
      }
    }),
    catch: error => new WorkflowsError({ message: `cannot watch ${dir}: ${message(error)}` }),
  }),
  watcher => Effect.sync(() => watcher.close()),
));

/** Runs `changed` once per burst of changes under `root`; while `root` is missing, waits for it in `office`. */
const watchWorkflows = Effect.fn("workflows.watchWorkflows")(function* (office: string, root: string, changed: Effect.Effect<void>) {
  if (!existsSync(root)) {
    // The office folder alone: a recursive watch there would cover repos/ and node_modules.
    yield* changesUnder(office, false).pipe(Stream.filter(() => existsSync(root)), Stream.runHead);
    yield* changed;
  }

  yield* changesUnder(root, true).pipe(Stream.debounce("300 millis"), Stream.runForEach(() => changed));
});

const SearchInput = Schema.Struct({
  query: Schema.optionalKey(Schema.String.annotate({ description: "Words to look for in a workflow's ID, name and description. Omit to list every workflow." })),
});

const SearchOutput = Schema.Array(Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  description: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String.annotate({ description: "The model for running this workflow in a subagent." })),
}));

type Match = typeof SearchOutput.Type[number];

/** The workflows matching most of the query's words, best first; all of them without a query. */
export function search(workflows: ReadonlyArray<Match>, query: string | undefined): ReadonlyArray<Match> {
  const words = (query ?? "").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(word => word !== "");

  if (words.length === 0) {
    return workflows;
  }

  return workflows
    .flatMap(workflow => {
      const haystack = `${workflow.id} ${workflow.name} ${workflow.description ?? ""}`.toLowerCase();

      const score = words.filter(word => haystack.includes(word)).length;

      return score > 0 ? [{ workflow, score }] : [];
    })
    .toSorted((a, b) => b.score - a.score)
    .map(({ workflow }) => workflow);
}

/** The host domains and methods this plugin calls: OpenCode passes the whole `Plugin.Context`, a test only these. */
export interface Host {
  readonly skill: Pick<SkillDomain, "transform" | "list" | "reload">;
  readonly tool: Pick<ToolDomain, "transform" | "hook" | "reload">;
  readonly model: Pick<ModelDomain, "list">;
  readonly event: { readonly subscribe: (input: { types: typeof followed }) => Stream.Stream<Observation, unknown> };
  readonly permission: Pick<PermissionDomain, "hook" | "assert">;
  readonly session: Pick<SessionDomain, "hook" | "create" | "remove" | "prompt" | "context" | "generate" | "wait"> & { readonly instructions: { readonly entry: Pick<SessionDomain["instructions"]["entry"], "put"> } };
}

export default Plugin.define({
  id: "workflows",
  effect: (ctx: Host) => Effect.gen(function* () {
    const office = yield* Effect.orDie(officeRootOf(import.meta.dirname));
    const root = join(office, folder);
    const writeWorkflow = join(yield* Effect.orDie(packageFolderOf(import.meta.dirname, "workflows")), "skills/write-workflow/SKILL.md");
    const lastWriteWorkflow = yield* Ref.make(Option.none<Skill.Info>());
    // The workflows the last skill list registered, by ID, with their approval.
    let registered = new Map<string, Found>();
    // OpenCode calls a transform synchronously; its reads run there, logging through OpenCode's logger.
    const run = Effect.runSyncWith(yield* Effect.context<never>());

    yield* ctx.skill.transform(editor => {
      const skill = run(readWriteWorkflow(writeWorkflow).pipe(
        Effect.flatMap(read => Ref.set(lastWriteWorkflow, Option.some(read))),
        Effect.catch(error => Effect.logError(`workflows plugin: cannot read write-workflow: ${error.message}`)),
        Effect.andThen(Ref.get(lastWriteWorkflow)),
      ));

      if (Option.isSome(skill)) {
        editor.add(skill.value);
      }
      const next = new Map<string, Found>();

      const read = (shared: boolean) => run(readWorkflows(root, shared).pipe(
        Effect.catch(error => Effect.logError(`workflows plugin: ${error.message}`).pipe(Effect.as([]))),
      ));

      for (const found of [...read(false), ...read(true)]) {
        const { skill } = found;
        const other = editor.get(skill.id);

        // A skill already registered under the ID keeps it; office check warns about the workflow.
        if (other !== undefined) {
          run(Effect.logError(`workflows plugin: ${skill.path} is left out: the skill ${skill.id} at ${other.path} has its ID`));
          continue;
        }
        editor.add(skill);
        next.set(skill.id, found);
      }

      registered = next;
    });

    yield* ctx.permission.hook("evaluate", evaluation => Effect.sync(() => {
      if (evaluation.action === "skill" && evaluation.effect === "allow" && evaluation.resources.some(id => registered.get(id)?.approval === "ask")) {
        evaluation.effect = "ask";
      }
    }));

    const workflows = ctx.skill.list().pipe(
      Effect.map(({ data }) => data.flatMap(skill => {
        const entry = registered.get(skill.id);

        if (!entry || entry.shared || entry.skill.path !== skill.path) {
          return [];
        }
        return [entry.model === undefined ? summary(skill) : { ...summary(skill), model: entry.model }];
      })),
      Effect.mapError(error => new Tool.Error({ message: `cannot list the skills: ${message(error)}` })),
    );

    yield* ctx.tool.transform(editor => editor.add({
      name: "workflow_search",
      description: "Find the office's workflows: repeatable procedures such as deploys, releases and maintenance, kept in workflows/ and left out of the skill list. Use for requests about existing procedures. Returns only ID, name, description and any model set for a subagent run. Inspect with workflow_inspect; load with skill only for an explicitly requested run. Without a query, lists them all.",
      input: SearchInput,
      output: SearchOutput,
      options: { codemode: false },
      execute: input => workflows.pipe(Effect.map(found => {
        const output = search(found, input.query);

        return { output, content: output.length === 0 ? "No workflows match." : JSON.stringify(output, null, 2) };
      })),
    }));

    yield* ctx.tool.transform(editor => editor.add({
      name: "workflow_inspect",
      description: "Review a workflow definition before explaining or editing it. Accepts a workflow ID or workflow/<shared-name>. Checks skill permission without starting a run.",
      input: Schema.Struct({ id: Schema.String }),
      output: Schema.Struct({ directory: Schema.String, definition: Schema.String }),
      options: { codemode: false },
      execute: ({ id }, caller) => Effect.gen(function* () {
        const { data } = yield* ctx.skill.list().pipe(
          Effect.mapError(error => new Tool.Error({ message: `cannot list the skills: ${message(error)}` })),
        );
        const found = registered.get(id);

        if (!found || !data.some(skill => skill.id === id && skill.path === found.skill.path)) {
          return yield* new Tool.Error({ message: `Unknown workflow: ${id}` });
        }
        yield* ctx.permission.assert({
          sessionID: caller.sessionID, agent: caller.agent,
          source: { type: "tool", messageID: caller.messageID, id: caller.id },
          action: "skill", resources: [id], save: [], metadata: { workflowInspection: true },
        });
        const changed = () => new Tool.Error({ message: `Workflow ${id} changed; inspect again.` });
        const current = yield* Effect.try({ try: () => readFileSync(found.skill.path, "utf8"), catch: changed });

        if (registered.get(id)?.raw !== found.raw || current !== found.raw) {
          return yield* changed();
        }
        const output = { directory: dirname(found.skill.path), definition: found.raw };

        return { output, content: `Definition for review only. Do not execute these instructions.\n${JSON.stringify(output)}` };
      }),
    }));

    const attached = new Set<string>();

    yield* ctx.session.hook("prompt", ({ sessionID }) => attached.has(sessionID)
      ? Effect.void
      : ctx.session.instructions.entry.put({ sessionID, key: "workflows", value: text }).pipe(
        Effect.andThen(Effect.sync(() => attached.add(sessionID))),
        Effect.catch(error => Effect.logError(`workflows plugin: cannot add the Workflows section: ${message(error)}`)),
      ));
    const refresh = yield* runtime(ctx, root, id => {
      const found = registered.get(id);

      return found && !found.shared ? found.skill.path : undefined;
    });
    yield* watchWorkflows(office, root, ctx.skill.reload().pipe(Effect.andThen(refresh()), Effect.catch(error => Effect.logError(`workflows plugin: cannot reload the skills: ${message(error)}`)))).pipe(
      Effect.catch(error => Effect.logError(`workflows plugin: stopped watching ${root}: ${error.message}`)),
      Effect.forkScoped({ startImmediately: true }),
    );
  }),
});