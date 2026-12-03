// Packages' full-sync work (a definition's `fullSync`): only a full `office sync` runs it, after
// that same sync admitted and applied the package set whole. The reader reports each item as a JSON
// line on its result pipe; sync shows each as a part of its stage and turns a failed one into a
// FAILED line, which makes it exit 1 while every other item, and plugin clones, still complete.
import { writeSync } from "node:fs";
import { Effect, FileSystem, Result, Schema, Stream } from "effect";

import type { ItemResult } from "../../../sdk/index.ts";
import { failure } from "../../lib/change.ts";
import type { Change } from "../../lib/change.ts";
import { resultDescriptor } from "../../command-stdout.ts";
import { gatherPackages, problemLines } from "../../gather.ts";
import { officeInfo } from "../../lifecycle-inputs.ts";
import { loadOffice, machineData, OfficeError } from "../../office.ts";
import type { Office } from "../../office.ts";
import { installedSelection, selectionFile } from "../installed/paths.ts";
import { selectionText } from "../installed/reader.ts";
import { startReader, workerStatus } from "../worker.ts";
import type { Called } from "../sources/manifest-schema.ts";
import type { Part, Stage } from "../../report/index.ts";
import { decode, openDecodeOptions } from "../../parse.ts";

/** How many items run at once, across packages. */
const slots = 8;

const Event = Schema.Union([
  Schema.Struct({ type: Schema.Literal("planned"), count: Schema.Number }),
  Schema.Struct({ type: Schema.Literal("start"), id: Schema.Number, owner: Schema.String, item: Schema.String }),
  Schema.Struct({ type: Schema.Literal("output"), id: Schema.Number, line: Schema.String }),
  Schema.Struct({ type: Schema.Literal("done"), id: Schema.Number, summary: Schema.optional(Schema.String) }),
  Schema.Struct({ type: Schema.Literal("failed"), id: Schema.Number, reason: Schema.String }),
  Schema.Struct({ type: Schema.Literal("problem"), text: Schema.String }),
]);

type Event = typeof Event.Type;

// Package code returns these, so an optional field may be present and undefined.
const ItemResult = Schema.Union([
  Schema.Struct({ ok: Schema.Literal(true), summary: Schema.optional(Schema.String) }),
  Schema.Struct({ ok: Schema.Literal(false), reason: Schema.NonEmptyString }),
]);

// The loader gives each item's `run` as a Called; a package's code is checked to be a function and its result parsed.
type Run = (output: (line: string) => void) => Called;

const Items = Schema.Array(Schema.Struct({ item: Schema.NonEmptyString, run: Schema.declare((value: unknown): value is Run => typeof value === "function") }));

type Planned = { owner: string; item: string; run: Run };

const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });

const messageOf = (error: unknown) => error instanceof Error ? error.message.trim() : String(error);

/** Whether `office`'s packages are the selection the installed set was published with. */
const selectsInstalledSet = Effect.fnUntraced(function* (office: Office) {
  const fs = yield* FileSystem.FileSystem;
  const recorded = yield* fs.readFile(selectionFile(office.dir)).pipe(Effect.map(bytes => utf8.decode(bytes)), Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)));

  return recorded !== undefined && recorded === selectionText(office);
});

/**
 * Gathers installed packages, asks each `fullSync` for its items and runs them, up to `slots` at
 * once in planned order, reporting through `emit`. Runs nothing when office.yaml's selection
 * differs from the installed set or a package doesn't load. `verbose` is the sync's own, for items
 * that can show more progress.
 */
export const runFullSync = Effect.fn("fullSync.run")(function* (office: Office, verbose: boolean, emit: (event: Event) => Effect.Effect<void>) {
  if (!(yield* selectsInstalledSet(office))) {
    return yield* emit({ type: "problem", text: "office.yaml's packages changed after this sync applied its package set, so no package's full-sync work ran; run office sync again" });
  }

  const gathered = yield* gatherPackages(office, { machine: true });

  if (!gathered.complete) {
    const problems = [...problemLines(gathered.problems), ...[...gathered.unread].map(name => `package ${name} didn't load`)];

    return yield* emit({ type: "problem", text: `no package's full-sync work ran: ${problems.join("; ")}` });
  }

  const planned: Array<Planned> = [];

  for (const { entry: { name }, manifest, settings } of gathered.packages) {
    const fullSync = manifest.fullSync;

    if (!fullSync) {
      continue;
    }

    const listed = yield* Effect.result(Effect.gen(function* () {
      const listed = decode(Items, yield* fullSync({ office: officeInfo(office), machineData: machineData(office, name), settings: structuredClone(settings), verbose }), openDecodeOptions);

      if (Result.isFailure(listed)) {
        return yield* Effect.fail("its fullSync must return a list of { item, run }");
      }
      const seen = new Set<string>();
      const items: Array<Planned> = [];

      for (const each of listed.success) {
        if (seen.has(each.item)) {
          return yield* Effect.fail(`its fullSync lists ${each.item} twice`);
        }
        seen.add(each.item);
        items.push({ owner: name, item: each.item, run: each.run });
      }

      return items;
    }));

    if (Result.isSuccess(listed)) {
      planned.push(...listed.success);
    } else {
      yield* emit({ type: "problem", text: `package ${name}: ${messageOf(listed.failure)}` });
    }
  }

  yield* emit({ type: "planned", count: planned.length });

  yield* Effect.forEach(planned, ({ owner, item, run }, id) => Effect.gen(function* () {
    yield* emit({ type: "start", id, owner, item });
    // Every item that has a slot starts before one runs: an item whose work never suspends would
    // otherwise finish before the next one starts.
    yield* Effect.yieldNow;

    // An item's output can arrive at any time while it runs, so it is sent as it comes.
    const context = yield* Effect.context<never>();
    const result = yield* Effect.result(run(line => Effect.runSyncWith(context)(emit({ type: "output", id, line }))));

    if (Result.isFailure(result)) {
      return yield* emit({ type: "failed", id, reason: messageOf(result.failure) || "it threw" });
    }
    const read = decode(ItemResult, result.success, openDecodeOptions);

    if (Result.isFailure(read)) {
      yield* emit({ type: "failed", id, reason: "its run returned something other than { ok: true } or { ok: false, reason }" });
    } else if (read.success.ok) {
      yield* emit({ type: "done", id, summary: read.success.summary });
    } else {
      yield* emit({ type: "failed", id, reason: read.success.reason });
    }
  }), { concurrency: slots, discard: true });
}, Effect.catchTag("PlatformError", error => Effect.fail(new OfficeError({ message: error.message }))));

/** In the reader: writes each event as a JSON line on the result pipe, which sync reads as it runs. */
export const emitEvent = (event: Event) => Effect.sync(() => {
  // The pipe is a descriptor the reader inherited, which FileSystem can't open by path.
  writeSync(resultDescriptor, `${JSON.stringify(event)}\n`);
});

/** A line the reader wrote, as an event; undefined when it isn't one. */
function readEvent(text: string): Event | undefined {
  const parsed = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Unknown))(text);

  if (Result.isFailure(parsed)) {
    return undefined;
  }
  const read = decode(Event, parsed.success, openDecodeOptions);

  return Result.isSuccess(read) ? read.success : undefined;
}

/**
 * Sync's step for packages' full-sync work: a reader runs it, with each item a part of `stage`
 * after the `earlier` parts. Succeeds with
 * one line per item that reported a summary and a FAILED line per failure: an item that failed, a
 * line from the reader that isn't an event, an item the reader started but never settled, and a
 * reader that didn't exit 0. Refuses to start the reader if another sync installed a set in
 * the meantime, and starts none when no package of the `applied` set declares full-sync work.
 * `verbose` asks the items for full progress.
 */
export const fullSyncStep = Effect.fn("fullSync.step")(function* (office: Office, applied: { selection: string; fullSync: boolean }, stage: Stage, earlier: number, verbose = false) {
  if ((yield* installedSelection(office.dir)) !== applied.selection) {
    return [failure("FAILED packages' full-sync work: another sync replaced this sync's package set before it ran; run office sync again")];
  }

  // Unless office.yaml changed since, or no longer reads: the reader reports either.
  if (!applied.fullSync && (yield* loadOffice(office.dir).pipe(Effect.flatMap(selectsInstalledSet), Effect.orElseSucceed(() => false)))) {
    return [];
  }
  const changes: Array<Change> = [];
  const parts = new Map<number, { owner: string; item: string; part: Part }>();
  let unreadable = 0;
  let planned = 0;
  let begun = 0;

  const failed = (text: string) => {
    const line = failure(`FAILED ${text}`);

    changes.push(line);

    return stage.error(line.failure);
  };

  const shown = Effect.fnUntraced(function* (each: Event) {
    if (each.type === "planned") {
      planned = each.count;

      if (each.count) {
        yield* stage.expect(earlier + each.count);
      }
    } else if (each.type === "problem") {
      yield* failed(each.text);
    } else if (each.type === "start") {
      begun++;
      parts.set(each.id, { owner: each.owner, item: each.item, part: yield* stage.part(`${each.owner}: ${each.item}`, "syncing") });
    } else {
      const started = parts.get(each.id);

      if (!started) {
        return;
      }

      if (each.type === "output") {
        yield* started.part.output(each.line);
      } else if (each.type === "done") {
        parts.delete(each.id);
        yield* started.part.done(each.summary);

        if (each.summary) {
          changes.push(`package ${started.owner}: ${started.item}: ${each.summary}`);
        }
      } else {
        parts.delete(each.id);
        yield* started.part.fail(each.reason);
        changes.push(failure(`FAILED package ${started.owner}: ${started.item}: ${each.reason}`));
      }
    }
  });

  // The reader forwards Ctrl+C until the scope closes, on every outcome.
  const status = yield* Effect.scoped(Effect.gen(function* () {
    const child = yield* startReader(office.dir, ["--full-sync", office.dir, ...(verbose ? ["verbose"] : [])]);
    const lines = child.getOutputFd(resultDescriptor).pipe(
      Stream.decodeText,
      Stream.splitLines,
      Stream.filter(line => line !== ""),
      Stream.mapError(error => new OfficeError({ message: `the package reader's result pipe failed: ${error.message}` })),
    );

    yield* lines.pipe(Stream.runForEach(text => {
      const each = readEvent(text);

      if (each === undefined) {
        return Effect.sync(() => {
          unreadable++;
        });
      }

      return shown(each);
    }));

    return yield* workerStatus(child).pipe(Effect.mapError(error => new OfficeError({ message: error.message })));
  }));

  if (unreadable) {
    yield* failed(`packages' full-sync work: the package reader sent ${unreadable === 1 ? "a line" : `${unreadable} lines`} sync can't read; run office sync again`);
  }

  // Each item the reader started and never settled, however it ended.
  for (const { owner, item, part } of parts.values()) {
    const reason = "it stopped before it finished; run office sync again";

    yield* part.fail(reason);
    changes.push(failure(`FAILED package ${owner}: ${item}: ${reason}`));
  }

  if (begun < planned) {
    yield* failed(`packages' full-sync work: ${planned - begun} of ${planned} items never started; run office sync again`);
  }

  if (status !== 0) {
    yield* failed(`packages' full-sync work stopped (exit ${status}); run office sync again`);
  }

  return changes;
});
