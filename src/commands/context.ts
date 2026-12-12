// `office context`: how many tokens the office adds to the first request of a session started in a
// folder, measured with real requests on the office's running OpenCode server. Each model gets a
// baseline probe in an empty folder outside the office and a probe in the folder; the difference is
// what the office adds.
import { Console, Effect, FileSystem, Result, Schedule, Schema } from "effect";
import { Command, Flag } from "effect/cli";

import { OfficeError } from "../office.ts";
import type { Office } from "../office.ts";
import { requestOpenCode } from "../features/opencode/opencode-request.ts";
import type { OpenCodeAnswer } from "../features/opencode/opencode-request.ts";
import { openDecodeOptions } from "../parse.ts";
import { callerDirectory } from "../lib/env.ts";
import { looseStruct } from "../schema.ts";
import { commandOffice, exitStatus, Invocation, OfficeFlag } from "./invocation.ts";

/** Every probe session's title. A run first deletes sessions with exactly this title, left by a crashed run. */
export const probeTitle = "office context probe";

const prompt = "Reply with exactly: OK";

// A model answers a one-line prompt in seconds, but a cold provider can take much longer.
const answerTimeoutMs = 300_000;

// The server records how the first request ended shortly after the wait returns.
const recorded = Schedule.spaced("500 millis").pipe(Schedule.upTo({ times: 10 }));

export type Model = { providerID: string; id: string; variant?: string };

const ModelReference = Schema.String.annotate({ message: "must be a model such as openai/gpt-6-luna#low" }).check(
  Schema.isPattern(/^[^/#\s]+\/[^#\s]+(?:#[^#\s]+)?$/, { message: "must be a model such as openai/gpt-6-luna#low: provider/model, with an optional #variant" }),
);

const isModelReference = Schema.is(ModelReference);

/** `provider/model#variant`, as OpenCode writes a model, split into what its API takes. */
export function parseModel(text: string): Result.Result<Model, OfficeError> {
  if (!isModelReference(text)) {
    return Result.fail(new OfficeError({ message: `${text} is not a model such as openai/gpt-6-luna#low: provider/model, with an optional #variant` }));
  }

  const slash = text.indexOf("/");
  const hash = text.indexOf("#");
  const id = text.slice(slash + 1, hash === -1 ? undefined : hash);

  return Result.succeed(hash === -1 ? { providerID: text.slice(0, slash), id } : { providerID: text.slice(0, slash), id, variant: text.slice(hash + 1) });
}

const Created = Schema.fromJsonString(Schema.Struct({ data: Schema.Struct({ id: Schema.String }) }));

const SessionList = Schema.fromJsonString(Schema.Struct({
  data: Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.optionalKey(Schema.String) })),
  cursor: Schema.optionalKey(Schema.NullOr(Schema.Struct({ next: Schema.optionalKey(Schema.NullOr(Schema.String)) }))),
}));

const Tokens = Schema.Struct({ input: Schema.Number, output: Schema.Number, reasoning: Schema.optionalKey(Schema.Number), cache: Schema.Struct({ read: Schema.Number, write: Schema.Number }) });

const Messages = Schema.fromJsonString(Schema.Struct({
  data: Schema.Array(looseStruct({
    type: Schema.String,
    finish: Schema.optionalKey(Schema.String),
    tokens: Schema.optionalKey(Tokens),
    error: Schema.optionalKey(looseStruct({ message: Schema.optionalKey(Schema.String), status: Schema.optionalKey(Schema.Number) })),
    time: Schema.optionalKey(looseStruct({ created: Schema.optionalKey(Schema.Number) })),
  })),
}));

const Entries = Schema.fromJsonString(Schema.Struct({ data: Schema.Array(Schema.Struct({ key: Schema.String, value: Schema.String })) }));

type Entry = { key: string; value: string };

type Message = (typeof Messages.Type)["data"][number];

/** One probe's outcome: the first request's tokens (input and cache), or why it failed. */
type Probe = { ok: true; total: number; entries?: ReadonlyArray<Entry> } | { ok: false; error: string };

const unmeasured = (error: string): Probe => ({ ok: false, error });

const counted = (total: number, entries?: ReadonlyArray<Entry>): Probe => (entries === undefined ? { ok: true, total } : { ok: true, total, entries });

/** What a failed answer says, briefly, for a one-line report. */
function failure(what: string, answer: OpenCodeAnswer): string {
  const text = answer.body.replaceAll(/\s+/g, " ").trim();

  return `${what} answered HTTP ${answer.status}${text === "" ? "" : `: ${text.slice(0, 200)}`}`;
}

/** Deletes sessions titled exactly `probeTitle`, which a crashed earlier run left. Returns how many. */
export const removeStrayProbes = Effect.fn("context.removeStrayProbes")(function* (office: Office) {
  const strays: Array<string> = [];
  let cursor: string | undefined;

  // The server's search is fuzzy; only an exact title match is a probe. A cursor carries the search.
  for (let page = 0; page < 50; page++) {
    const query = cursor === undefined ? `search=${encodeURIComponent(probeTitle)}&limit=100` : `cursor=${encodeURIComponent(cursor)}&limit=100`;
    const answer = yield* requestOpenCode(office, "GET", `/api/session?${query}`);

    if (!answer.ok) {
      return yield* new OfficeError({ message: `${failure(`OpenCode at ${answer.server}`, answer)} when listing sessions` });
    }

    const list = yield* Schema.decodeUnknownEffect(SessionList)(answer.body, openDecodeOptions).pipe(
      Effect.mapError(() => new OfficeError({ message: `OpenCode at ${answer.server} did not return a session list` })),
    );

    strays.push(...list.data.filter((session) => session.title === probeTitle).map((session) => session.id));
    cursor = list.cursor?.next ?? undefined;

    if (list.data.length === 0 || cursor === undefined) {
      break;
    }
  }

  for (const id of new Set(strays)) {
    yield* deleteSession(office, id);
  }

  return new Set(strays).size;
});

const deleteSession = Effect.fn("context.deleteSession")(function* (office: Office, id: string) {
  const answer = yield* requestOpenCode(office, "DELETE", `/api/session/${encodeURIComponent(id)}`);

  if (!answer.ok && answer.status !== 404) {
    return yield* new OfficeError({ message: `${failure(`OpenCode at ${answer.server}`, answer)} when deleting probe session ${id}` });
  }
});

/** The probe's first answer, or why there is none. */
type Answer = { message: Message; error?: undefined } | { message?: undefined; error: string };

/** What a look at the session's messages found: its answer, or the first assistant message so far. */
type Look = { done: true; answer: Answer } | { done: false; first: Message | undefined };

/** One look at the session's messages: its first assistant message, and whether the server has recorded how its request ended. */
const lookForAnswer = Effect.fn("context.lookForAnswer")(function* (office: Office, id: string) {
  const answer = yield* requestOpenCode(office, "GET", `/api/session/${encodeURIComponent(id)}/message`);

  if (!answer.ok) {
    return { done: true, answer: { error: failure("reading the session's messages", answer) } } satisfies Look;
  }

  const result = Schema.decodeUnknownResult(Messages)(answer.body, openDecodeOptions);

  if (Result.isFailure(result)) {
    return { done: true, answer: { error: `OpenCode at ${answer.server} did not return session messages` } } satisfies Look;
  }

  const answers = result.success.data.filter((message) => message.type === "assistant");
  const first = answers.reduce<Message | undefined>((earliest, message) => earliest === undefined || (message.time?.created ?? 0) < (earliest.time?.created ?? 0) ? message : earliest, undefined);

  if (first !== undefined && (first.finish !== undefined || first.error !== undefined || first.tokens !== undefined)) {
    return { done: true, answer: { message: first } } satisfies Look;
  }

  return { done: false, first } satisfies Look;
});

/** The first assistant message, once the server has recorded how its request ended. */
const firstAnswer = Effect.fn("context.firstAnswer")(function* (office: Office, id: string) {
  const last: Look = yield* lookForAnswer(office, id).pipe(Effect.repeat({ schedule: recorded, until: (look: Look) => look.done }));

  return last.done ? last.answer : { error: last.first === undefined ? "the session has no answer" : "the answer never finished" } satisfies Answer;
});

/** The probe's first request, from its finished first answer. */
const measured = Effect.fn("context.measured")(function* (office: Office, id: string, withEntries: boolean) {
  const prompted = yield* requestOpenCode(office, "POST", `/api/session/${encodeURIComponent(id)}/prompt`, { body: { text: prompt }, timeoutMs: answerTimeoutMs });

  if (!prompted.ok) {
    return unmeasured(failure("the prompt", prompted));
  }

  const waited = yield* requestOpenCode(office, "POST", `/api/experimental/session/${encodeURIComponent(id)}/wait`, { timeoutMs: answerTimeoutMs });

  if (!waited.ok) {
    return unmeasured(failure("waiting for the answer", waited));
  }

  const answer = yield* firstAnswer(office, id);

  if (answer.message === undefined) {
    return unmeasured(answer.error);
  }

  const { message } = answer;

  if (message.finish === "error" || message.error !== undefined) {
    const status = message.error?.status === undefined ? "" : ` (HTTP ${message.error.status})`;

    return unmeasured(`${message.error?.message ?? "the request failed"}${status}`);
  }

  if (message.tokens === undefined) {
    return unmeasured("the answer has no token counts");
  }

  const total = message.tokens.input + message.tokens.cache.read + message.tokens.cache.write;

  if (!withEntries) {
    return counted(total);
  }

  const listed = yield* requestOpenCode(office, "GET", `/api/experimental/session/${encodeURIComponent(id)}/instructions/entries`);

  if (!listed.ok) {
    return counted(total);
  }

  const entries = Schema.decodeUnknownResult(Entries)(listed.body, openDecodeOptions);

  return counted(total, Result.isSuccess(entries) ? entries.success.data : undefined);
});

/** One session in `directory` with `model`: one prompt, its first request's tokens, then the session deleted. */
const probe = Effect.fn("context.probe")(function* (office: Office, directory: string, model: Model, withEntries: boolean) {
  const created = yield* requestOpenCode(office, "POST", "/api/session", { body: { title: probeTitle, location: { directory }, model } });

  if (!created.ok) {
    return unmeasured(failure("creating the session", created));
  }

  const session = Schema.decodeUnknownResult(Created)(created.body, openDecodeOptions);

  if (Result.isFailure(session)) {
    return unmeasured(`OpenCode at ${created.server} did not return the created session`);
  }

  const id = session.success.data.id;
  // The session is deleted however the probe ended; a failed deletion is the run's failure.
  const outcome = yield* Effect.exit(measured(office, id, withEntries));

  yield* deleteSession(office, id);

  return yield* outcome;
});

function count(value: number): string {
  return value.toLocaleString("en-US");
}

/**
 * Probes each model in an empty folder and in `folder`, and reports what the office adds. `failed`
 * is true when any model's request failed; the others are still measured.
 */
export const contextReport = Effect.fn("context.report")(function* (office: Office, folder: string, models: ReadonlyArray<string>) {
  if (models.length === 0) {
    return yield* new OfficeError({ message: "pass --model <provider/model#variant> to select a model to measure" });
  }

  const parsed: Array<{ text: string; model: Model }> = [];

  for (const text of models) {
    parsed.push({ text, model: yield* Effect.fromResult(parseModel(text)) });
  }

  const fs = yield* FileSystem.FileSystem;
  const info = yield* fs.stat(folder).pipe(Effect.orElseSucceed(() => undefined));

  if (info?.type !== "Directory") {
    return yield* new OfficeError({ message: `${folder} is not a folder` });
  }

  const lines: Array<string> = [];
  const removed = yield* removeStrayProbes(office);

  if (removed > 0) {
    lines.push(`Removed ${removed} probe session${removed === 1 ? "" : "s"} left by an earlier run.`, "");
  }

  const width = Math.max(...models.map((text) => text.length));
  const rows: Array<string> = [];
  let failed = false;
  let listed: ReadonlyArray<Entry> | undefined;

  yield* Effect.scoped(Effect.gen(function* () {
    const baseline = yield* fs.makeTempDirectoryScoped({ prefix: "office-context-" });

    for (const { text, model } of parsed) {
      const empty = yield* probe(office, baseline, model, false);
      const here = empty.ok ? yield* probe(office, folder, model, listed === undefined) : empty;

      if (!empty.ok || !here.ok) {
        failed = true;
        rows.push(`${text.padEnd(width)}  failed: ${!empty.ok ? empty.error : !here.ok ? here.error : ""}`);
        continue;
      }

      listed ??= here.entries;
      rows.push(`${text.padEnd(width)}  baseline ${count(empty.total).padStart(7)}  folder ${count(here.total).padStart(7)}  office adds ${`${here.total >= empty.total ? "+" : ""}${count(here.total - empty.total)}`.padStart(7)}`);
    }
  })).pipe(Effect.catchTag("PlatformError", (error) => Effect.fail(new OfficeError({ message: error.message }))));

  lines.push(`Tokens in the first request of a session in ${folder}, against an empty folder:`, ...rows.map((row) => `  ${row}`));

  if (listed !== undefined) {
    const entries = listed;
    const keyWidth = Math.max(0, ...entries.map((entry) => entry.key.length));

    lines.push("", entries.length === 0 ? "No plugin instruction entries in the folder's session." : "Plugin instruction entries in the folder's session (characters):");

    for (const entry of entries) {
      lines.push(`  ${entry.key.padEnd(keyWidth)}  ${count(entry.value.length).padStart(7)}`);
    }
  }

  return { text: lines.join("\n"), failed };
});

export const contextCommand = Command.make(
  "context",
  {
    models: Flag.String("model").pipe(
      Flag.withMetavar("provider/model#variant"),
      Flag.withSchema(ModelReference),
      Flag.withDescription("a model to measure with; repeat it to compare models"),
      Flag.atLeast(1),
    ),
  },
  ({ models }) => Effect.gen(function* () {
    const office = yield* commandOffice;
    const report = yield* contextReport(office, (yield* callerDirectory) ?? (yield* Invocation).projectDir, models);

    yield* Console.log(report.text);

    if (report.failed) {
      yield* exitStatus(1);
    }
  }),
).pipe(
  Command.withDescription("measure the tokens the office adds to the first request of a session in the current folder, against an empty folder, on the running OpenCode server. Repeat --model to compare models"),
  Command.withShortDescription("measure the tokens the office adds to the first request of a session in the current folder"),
  Command.withGlobalFlags([OfficeFlag]),
);
