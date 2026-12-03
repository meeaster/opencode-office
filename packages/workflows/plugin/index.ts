// The workflows package's plugin: registers each workflows/<id>/SKILL.md as a skill left out of the model's
// skill list, ending with an After the run section, the visible write-workflow skill, the workflow_search tool that finds the workflows, a permission
// hook that asks the owner before a workflow loads unless it allows it, and the session's Workflows section.
import { existsSync, readdirSync, readFileSync, watch } from "node:fs";
import { join } from "node:path";
import { Effect, Option, Queue, Ref, Result, Schema, Stream } from "effect";
import { Plugin, Skill, Tool } from "@opencode/plugin/effect";
import type { PermissionDomain } from "@opencode/plugin/effect/permission";
import type { SessionDomain } from "@opencode/plugin/effect/session";
import type { SkillDomain } from "@opencode/plugin/effect/skill";
import type { ToolDomain } from "@opencode/plugin/effect/tool";
import { officeRootOf, packageFolderOf } from "@office/sdk/applied-settings";
import { afterTheRun, type Approval, folder, parseWorkflow } from "../workflow.ts";

export const text = [
  "# Workflows",
  "This office keeps repeatable procedures (deploys, releases, maintenance) as workflows in",
  "`workflows/<id>/`. They are skills left out of your skill list. Use one only when the user",
  "asks for a workflow by that word (\"run the deploy workflow\"): then find it with",
  "`workflow_search` and load it with the `skill` tool. Otherwise don't look for workflows,",
  "even when a request resembles one. To create or change one, use the `write-workflow` skill.",
  "Loading a workflow may ask the user first; reading its files is not a way around that.",
].join("\n");

class WorkflowsError extends Schema.TaggedError<WorkflowsError>()("WorkflowsError", { message: Schema.String }) {}

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

const decodeSkill = Schema.decodeUnknownResult(Skill.Info);

const toSkill = (input: unknown) => Result.mapError(decodeSkill(input), error => new WorkflowsError({ message: error.message }));

/** The write-workflow skill from the installed package's SKILL.md. */
const readWriteWorkflow = Effect.fn("workflows.readWriteWorkflow")(function* (path: string) {
  const text = yield* Effect.try({ try: () => readFileSync(path, "utf8"), catch: error => new WorkflowsError({ message: `cannot read ${path}: ${message(error)}` }) });
  const read = parseWorkflow("write-workflow", text);

  if (read.description === undefined) return yield* new WorkflowsError({ message: `${path} needs front matter with a description` });

  return yield* Effect.fromResult(toSkill({ id: read.id, name: read.name, description: read.description, path, content: read.content }));
});

type Found = { readonly skill: Skill.Info; readonly approval: Approval };

/** Every workflows/<id>/SKILL.md, as a skill out of the model's list. One that can't be read is logged and left out. */
const readWorkflows = Effect.fn("workflows.readWorkflows")(function* (root: string) {
  if (!existsSync(root)) return [];
  const ids = yield* Effect.try({ try: () => readdirSync(root, { withFileTypes: true }), catch: error => new WorkflowsError({ message: `cannot list ${root}: ${message(error)}` }) });
  const found: Array<Found> = [];

  for (const entry of ids.toSorted((a, b) => a.name.localeCompare(b.name))) {
    const path = join(root, entry.name, "SKILL.md");

    if (entry.name.startsWith(".") || !entry.isDirectory() || !existsSync(path)) continue;
    const read = yield* Effect.try({ try: () => readFileSync(path, "utf8"), catch: error => new WorkflowsError({ message: `cannot read ${path}: ${message(error)}` }) }).pipe(
      Effect.map(text => parseWorkflow(entry.name, text)),
      Effect.flatMap(workflow => toSkill({ id: workflow.id, name: workflow.name, ...(workflow.description === undefined ? {} : { description: workflow.description }), autoinvoke: false, path, content: workflow.content + afterTheRun(join(root, entry.name)) }).pipe(
        Result.map(skill => ({ skill, approval: workflow.approval })),
        Effect.fromResult,
      )),
      Effect.map(Option.some),
      Effect.catch(error => Effect.logError(`workflows plugin: ${error.message}`).pipe(Effect.as(Option.none<Found>()))),
    );

    if (Option.isSome(read)) found.push(read.value);
  }

  return found;
});

const changesUnder = (dir: string, recursive: boolean) => Stream.callback<void, WorkflowsError>(queue => Effect.acquireRelease(
  Effect.try({
    try: () => watch(dir, { recursive }, () => Queue.offerUnsafe(queue, undefined)),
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

const SearchOutput = Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String, description: Schema.optionalKey(Schema.String) }));

type Match = typeof SearchOutput.Type[number];

/** The workflows matching most of the query's words, best first; all of them without a query. */
export function search(workflows: ReadonlyArray<Match>, query: string | undefined): ReadonlyArray<Match> {
  const words = (query ?? "").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(word => word !== "");

  if (words.length === 0) return workflows;

  return workflows
    .map(workflow => {
      const haystack = `${workflow.id} ${workflow.name} ${workflow.description ?? ""}`.toLowerCase();

      return { workflow, score: words.filter(word => haystack.includes(word)).length };
    })
    .filter(({ score }) => score > 0)
    .toSorted((a, b) => b.score - a.score)
    .map(({ workflow }) => workflow);
}

/** The host domains and methods this plugin calls: OpenCode passes the whole `Plugin.Context`, a test only these. */
export interface Host {
  readonly skill: Pick<SkillDomain, "transform" | "list" | "reload">;
  readonly tool: Pick<ToolDomain, "transform">;
  readonly permission: Pick<PermissionDomain, "hook">;
  readonly session: Pick<SessionDomain, "hook"> & { readonly instructions: { readonly entry: Pick<SessionDomain["instructions"]["entry"], "put"> } };
}

export default Plugin.define({
  id: "workflows",
  effect: (ctx: Host) => Effect.gen(function* () {
    const office = yield* Effect.orDie(officeRootOf(import.meta.dirname));
    const root = join(office, folder);
    const writeWorkflow = join(yield* Effect.orDie(packageFolderOf(import.meta.dirname, "workflows")), "skills/write-workflow/SKILL.md");
    const lastWriteWorkflow = yield* Ref.make(Option.none<Skill.Info>());
    // The workflows the last skill list registered, by ID, with their approval.
    let registered = new Map<string, { readonly path: string; readonly approval: Approval }>();
    // OpenCode calls a transform synchronously; its reads run there, logging through OpenCode's logger.
    const run = Effect.runSyncWith(yield* Effect.context<never>());

    yield* ctx.skill.transform(editor => {
      const skill = run(readWriteWorkflow(writeWorkflow).pipe(
        Effect.flatMap(read => Ref.set(lastWriteWorkflow, Option.some(read))),
        Effect.catch(error => Effect.logError(`workflows plugin: cannot read write-workflow: ${error.message}`)),
        Effect.andThen(Ref.get(lastWriteWorkflow)),
      ));

      if (Option.isSome(skill)) editor.add(skill.value);
      const next = new Map<string, { readonly path: string; readonly approval: Approval }>();

      for (const { skill, approval } of run(readWorkflows(root).pipe(Effect.catch(error => Effect.logError(`workflows plugin: ${error.message}`).pipe(Effect.as([])))))) {
        const other = editor.get(skill.id);

        // A skill already registered under the ID keeps it; office check warns about the workflow.
        if (other !== undefined) {
          run(Effect.logError(`workflows plugin: ${skill.path} is left out: the skill ${skill.id} at ${other.path} has its ID`));
          continue;
        }
        editor.add(skill);
        next.set(skill.id, { path: skill.path, approval });
      }

      registered = next;
    });

    yield* watchWorkflows(office, root, ctx.skill.reload().pipe(Effect.catch(error => Effect.logError(`workflows plugin: cannot reload the skills: ${message(error)}`)))).pipe(
      Effect.catch(error => Effect.logError(`workflows plugin: stopped watching ${root}: ${error.message}`)),
      Effect.forkScoped({ startImmediately: true }),
    );

    yield* ctx.permission.hook("evaluate", evaluation => Effect.sync(() => {
      if (evaluation.action === "skill" && evaluation.effect === "allow" && evaluation.resources.some(id => registered.get(id)?.approval === "ask")) {
        evaluation.effect = "ask";
      }
    }));

    const workflows = ctx.skill.list().pipe(
      Effect.map(({ data }) => data.flatMap(skill => registered.get(skill.id)?.path === skill.path
        ? [{ id: skill.id, name: skill.name, ...(skill.description === undefined ? {} : { description: skill.description }) }]
        : [])),
      Effect.mapError(error => new Tool.Error({ message: `cannot list the skills: ${message(error)}` })),
    );

    yield* ctx.tool.transform(editor => editor.add({
      name: "workflow_search",
      description: "Find the office's workflows: repeatable procedures such as deploys, releases and maintenance, kept in workflows/ and left out of the skill list. Use only when the user asks for a workflow by that word. Returns each match's id, name and description; load one with the skill tool by its id. Without a query, lists them all.",
      input: SearchInput,
      output: SearchOutput,
      options: { codemode: false },
      execute: input => workflows.pipe(Effect.map(found => {
        const output = search(found, input.query);

        return { output, content: output.length === 0 ? "No workflows match." : JSON.stringify(output, null, 2) };
      })),
    }));

    const attached = new Set<string>();

    yield* ctx.session.hook("prompt", ({ sessionID }) => attached.has(sessionID)
      ? Effect.void
      : ctx.session.instructions.entry.put({ sessionID, key: "workflows", value: text }).pipe(
        Effect.andThen(Effect.sync(() => attached.add(sessionID))),
        Effect.catch(error => Effect.logError(`workflows plugin: cannot add the Workflows section: ${message(error)}`)),
      ));
  }),
});