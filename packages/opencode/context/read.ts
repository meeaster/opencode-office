// The context engine: reads one fresh probe (CLI only) or one existing session (any read-only
// transport), attributes it once, and returns a typed snapshot that terminal text, JSON and the
// Desktop API all render. Only names, sizes and evidence are in the snapshot's summary; prompt text,
// entry values and skill bodies stay in its `texts` map for explicit inspection.
import { join } from "node:path";
import { Effect, Exit, FileSystem, Result } from "effect";
import { PackageError } from "@office/core/sdk";
import { formatModel } from "./args.ts";
import type { ModelRef } from "./args.ts";
import { Accepted, Created, DefaultModel, Entries, Info, locationQuery, Mcp, Messages, Plugins, Raw, read, send, Session, Skills, StoredMessages, Usage } from "./api.ts";
import type { Api, Get } from "./api.ts";
import { firstTurn } from "./first-turn.ts";
import type { FirstTurn, StoredMessage } from "./first-turn.ts";
import { account, pluginPackage, skillOwner, totals } from "./report.ts";
import type { Accounting, Contribution, Evidence, Inventory, Origins, Scope, Section } from "./report.ts";

/** Every probe session's title, distinct from `office opencode context probe`'s measured probes. */
export const probeTitle = "office opencode context estimate";

// Fixed, inert text: the prompt is admitted with resume false, so no model ever reads it.
const probeText = "Context estimate. Do not reply.";

type UsageData = typeof Usage.Type.data;

/** Provider measurements, separate from estimates; absent values are unavailable, never zero. */
export type Measurements = {
  readonly available: boolean;
  readonly latestPrompt?: number;
  readonly window: { readonly limit: number; readonly compactionTrigger?: number };
  readonly compactions: number;
  readonly period: "whole session" | "active period after compaction";
  /** The steps OpenCode reports: at most the last `reportLimit`, so `first` is the first reported step when `truncated`. */
  readonly steps: { readonly count: number; readonly reportLimit: number; readonly truncated: boolean; readonly first?: number; readonly last?: number };
  readonly provider: { readonly cumulativePrompt: number; readonly uncachedInput: number; readonly cacheRead: number; readonly cacheWrite: number; readonly readShare?: number };
  readonly growth?: { readonly total: number; readonly from: "first step" | "first reported step"; readonly drivers: ReadonlyArray<{ readonly source: string; readonly tokens: number }> };
};

export type Summary = {
  readonly kind: "fresh" | "session";
  readonly sessionID?: string;
  readonly directory: string;
  readonly model?: string;
  readonly opencode: string;
  readonly estimate: {
    readonly total: number;
    readonly lifecycle: ReadonlyArray<{ readonly name: string; readonly tokens: number }>;
    readonly kinds: ReadonlyArray<{ readonly kind: string; readonly tokens: number }>;
    readonly owners: ReadonlyArray<{ readonly owner: string; readonly scope: Scope; readonly tokens: number }>;
    readonly scopes: ReadonlyArray<{ readonly scope: string; readonly tokens: number }>;
    readonly history?: ReadonlyArray<{ readonly category: string; readonly tokens: number }>;
    readonly skills?: { readonly listing: number; readonly loadedBodies: number };
  };
  readonly measurements?: Measurements;
  readonly inventory: {
    readonly skills: { readonly registered: number; readonly advertised: number; readonly onDemandChars: number };
    readonly codeMode: { readonly tools: number; readonly shown: number };
    readonly detail: Inventory;
  };
  readonly instructions?: { readonly stored: ReadonlyArray<{ readonly key: string; readonly chars: number; readonly owner: string; readonly rendered?: number }>; readonly drift: ReadonlyArray<string> };
  readonly provenance: {
    readonly prompt: "current" | "reconstructed";
    readonly server?: string;
    readonly probe?: { readonly id: string; readonly removed: true; readonly hooks: { readonly before: Size; readonly after: Size; readonly changed: ReadonlyArray<{ readonly source: string; readonly chars: number }> } };
  };
  readonly limitations: ReadonlyArray<string>;
};

type Size = { readonly tokens: number; readonly chars: number };

/** One snapshot: the summary, ordered contributions per section, and text only for explicit inspection. */
export type Snapshot = {
  readonly summary: Summary;
  readonly system: ReadonlyArray<Contribution>;
  readonly tools: ReadonlyArray<Contribution>;
  readonly firstTurn: Omit<FirstTurn, "texts">;
  readonly texts: ReadonlyMap<string, string>;
};

const sections = (usage: UsageData): Array<Section> => [
  ...usage.prompt.system.map(part => ({ slot: "system" as const, source: part.source, label: part.label, chars: part.chars, tokens: part.tokens, text: part.text })),
  ...usage.prompt.tools.map(part => ({ slot: "tools" as const, source: part.source, label: part.label, chars: part.chars, tokens: part.tokens, text: part.text })),
];

// OpenCode 2.5.1 reports only a session's last 200 steps; its cache totals cover every step of the period.
const stepReportLimit = 200;

// The first turn is read from at most this many stored messages, oldest first.
const messagePage = 50;
const messagePages = 4;

/** Stored messages, oldest first, until the first turn's reply or the bound; `complete` when none were left unread. */
const storedMessages = Effect.fnUntraced(function* (get: Get, sessionID: string) {
  const messages: Array<StoredMessage> = [];
  let path = `/api/session/${sessionID}/message?order=asc&limit=${messagePage}`;

  for (let page = 0; page < messagePages; page++) {
    const answer = yield* read(get, StoredMessages, path);
    const next = answer.cursor?.next ?? undefined;

    messages.push(...answer.data);
    const user = messages.findIndex(message => message.type === "user");

    if (next === undefined || answer.data.length === 0) {
      return { messages, complete: true };
    }

    if (user !== -1 && messages.some((message, index) => index > user && (message.type === "assistant" || message.type === "compaction"))) {
      return { messages, complete: true };
    }
    path = `/api/session/${sessionID}/message?cursor=${encodeURIComponent(next)}&limit=${messagePage}`;
  }

  return { messages, complete: false };
});

const usagePath = (id: string, text: boolean) => `/api/experimental/session/${id}/context/usage${text ? "?includeText=true" : ""}`;

const realPath = (fs: FileSystem.FileSystem, path: string) => (path.startsWith("/") ? fs.realPath(path).pipe(Effect.orElseSucceed(() => path)) : Effect.succeed(path));

const commonLimitations = [
  "Token counts are OpenCode's estimates, not provider counts; only office opencode context probe --model measures with real requests.",
  "Ownership is confirmed by delivered paths or config entries; a name or plugin-code match alone is inferred.",
  "Contributions appear only when observed; hooks that run only on a real request are not enumerated.",
];

/** Local plugins' code, by package, to see which one names a server, entry or tool. */
const bundles = Effect.fnUntraced(function* (fs: FileSystem.FileSystem, folders: ReadonlyArray<readonly [string, string]>) {
  const code = new Map<string, string>();

  for (const [owner, folder] of folders) {
    const files = (yield* fs.readDirectory(folder).pipe(Effect.orElseSucceed((): Array<string> => []))).filter(file => /\.[cm]?js$/.test(file)).sort();
    const texts = yield* Effect.forEach(files, file => fs.readFileString(join(folder, file)).pipe(Effect.orElseSucceed(() => "")));

    code.set(owner, texts.join("\n"));
  }

  return code;
});

/** The packages this office installed: their delivered folders are the ownership evidence. */
export const installedPackages = (office: string) => Effect.flatMap(FileSystem.FileSystem, fs => fs.readDirectory(join(office, ".office/packages")).pipe(Effect.orElseSucceed((): Array<string> => [])));

const gatherEvidence = Effect.fnUntraced(function* (get: Get, office: string, home: string, directory: string, configMcp: ReadonlyMap<string, string>) {
  const fs = yield* FileSystem.FileSystem;
  const location = locationQuery(directory);
  const [plugins, skills, mcp] = yield* Effect.all([
    read(get, Plugins, `/api/plugin?${location}`),
    read(get, Skills, `/api/skill?${location}`),
    read(get, Mcp, `/api/mcp?${location}`),
  ]);
  const packages = new Set(yield* installedPackages(office));
  const pluginList = plugins.data.map(plugin => ({ id: plugin.id, builtin: plugin.source.type === "builtin", status: plugin.state.status, path: plugin.source.path }));
  const local = pluginList.flatMap(plugin => {
    const owner = pluginPackage({ office, packages }, plugin);

    return owner === undefined || plugin.path === undefined ? [] : [[owner, plugin.path] as const];
  });

  return {
    office,
    home,
    packages,
    configMcp,
    plugins: pluginList,
    bundles: yield* bundles(fs, local),
    skills: yield* Effect.forEach(skills.data, skill => Effect.map(realPath(fs, skill.path), path => ({ id: skill.id, name: skill.name ?? skill.id, path, bodyChars: skill.content?.length ?? 0 }))),
    mcp: mcp.data.map(server => ({ name: server.name, status: server.status.status })),
  } satisfies Evidence;
});

function estimate(accounting: Accounting) {
  const items = accounting.contributions;

  return {
    total: accounting.total,
    lifecycle: totals(items, item => item.lifecycle ?? "Other").filter(([, tokens]) => tokens !== 0).map(([name, tokens]) => ({ name, tokens })),
    kinds: totals(items, item => item.kind).map(([kind, tokens]) => ({ kind, tokens })),
    owners: totals(items, item => `${item.owner}\u0000${item.scope}`).map(([key, tokens]) => {
      const [owner] = key.split("\u0000");

      return { owner, scope: items.find(item => `${item.owner}\u0000${item.scope}` === key)?.scope ?? "unknown", tokens };
    }),
    scopes: totals(items, item => item.scope).map(([scope, tokens]) => ({ scope, tokens })),
  };
}

function inventory(accounting: Accounting) {
  const { skills, namespaces } = accounting.inventory;

  return {
    skills: { registered: skills.length, advertised: skills.filter(skill => skill.advertised).length, onDemandChars: skills.reduce((sum, skill) => sum + skill.bodyChars, 0) },
    codeMode: { tools: namespaces.reduce((sum, space) => sum + space.tools, 0), shown: namespaces.reduce((sum, space) => sum + space.shown, 0) },
    detail: accounting.inventory,
  };
}

const split = (accounting: Accounting) => ({
  system: accounting.contributions.filter(item => item.section === "system"),
  tools: accounting.contributions.filter(item => item.section === "tools"),
});

/** The probe's prompt must not have reached a model: no steps, tokens or replies. */
const quiet = Effect.fnUntraced(function* (get: Get, id: string, usage: UsageData) {
  const session = yield* read(get, Session, `/api/session/${id}`);
  const messages = yield* read(get, Messages, `/api/session/${id}/message`);
  const tokens = session.data.tokens;

  if (usage.steps.length > 0 || usage.window.measured > 0 || messages.data.some(message => message.type !== "user") || tokens.input + tokens.output + tokens.cache.read + tokens.cache.write > 0) {
    return yield* new PackageError({ message: `the probe session ${id} shows model activity; its numbers are not an estimate` });
  }
});

const remove = Effect.fnUntraced(function* (api: Api, id: string) {
  const removal = yield* Effect.result(api("DELETE", `/api/session/${id}`));
  const left = yield* Effect.result(api("GET", `/api/session/${id}`));

  if (Result.isSuccess(left) && left.success.status === 404) {
    return;
  }
  const why = Result.isFailure(removal) ? removal.failure.message : Result.isFailure(left) ? left.failure.message : "it is still there";

  return yield* new PackageError({ message: `could not remove the probe session ${id} (${why}); remove it with: opencode api DELETE /api/session/${id}` });
});

const size = (usage: UsageData): Size => ({ tokens: usage.estimatedTotal, chars: [...usage.prompt.system, ...usage.prompt.tools].reduce((sum, part) => sum + part.chars, 0) });

/**
 * CLI only. Creates one session at `directory` for `model`, admits a fixed prompt without resuming,
 * reads its context, and removes exactly that session whatever happened, interruption included.
 */
export const freshSnapshot = Effect.fnUntraced(function* (api: Api, server: string, office: string, home: string, directory: string, chosen: ModelRef | undefined, configMcp: ReadonlyMap<string, string>) {
  const get: Get = path => api("GET", path);
  const [info, fallback] = yield* Effect.all([
    read(get, Info, "/api/info"),
    chosen === undefined ? read(get, DefaultModel, `/api/model/default?${locationQuery(directory)}`) : Effect.succeed(undefined),
  ]);
  const model = chosen ?? fallback?.data ?? undefined;

  if (model === undefined) {
    return yield* new PackageError({ message: `OpenCode has no default model for ${directory}; pass --model provider/model` });
  }
  const evidence = yield* gatherEvidence(get, office, home, directory, configMcp);

  return yield* Effect.uninterruptibleMask(restore => Effect.gen(function* () {
    const created = yield* send(api, Created, "POST", "/api/session", { location: { directory }, model, title: probeTitle });
    const id = created.data.id;
    const measured = yield* Effect.exit(restore(Effect.gen(function* () {
      const before = yield* read(get, Usage, usagePath(id, false));

      yield* send(api, Accepted, "POST", `/api/session/${id}/prompt`, { text: probeText, resume: false });
      const after = yield* read(get, Usage, usagePath(id, true));

      yield* read(get, Entries, `/api/experimental/session/${id}/instructions/entries`);
      yield* quiet(get, id, after.data);

      return { before: before.data, after: after.data };
    })));
    const removed = yield* Effect.exit(remove(api, id));

    if (Exit.isFailure(removed)) {
      return yield* Effect.failCause(removed.cause);
    }

    if (Exit.isFailure(measured)) {
      return yield* Effect.failCause(measured.cause);
    }
    const { before, after } = measured.value;
    const sources = new Map(before.prompt.system.map(part => [part.source, part.chars]));
    const accounting = account(sections(after), after.estimatedTotal, evidence, () => "current");

    return {
      summary: {
        kind: "fresh",
        directory,
        model: formatModel(model),
        opencode: info.version,
        estimate: estimate(accounting),
        inventory: inventory(accounting),
        provenance: {
          prompt: "current",
          server,
          probe: { id, removed: true, hooks: { before: size(before), after: size(after), changed: after.prompt.system.filter(part => sources.get(part.source) !== part.chars).map(part => ({ source: part.source, chars: part.chars - (sources.get(part.source) ?? 0) })) } },
        },
        limitations: ["Excludes the user message. Request-time hooks may change this estimate.", ...commonLimitations],
      },
      ...split(accounting),
      firstTurn: { state: "unavailable", reason: "a fresh estimate has no first turn; pass --session", contributions: [] },
      texts: accounting.texts,
    } satisfies Snapshot;
  }));
});

/** Stored entries rendered with today's definitions are a reconstruction; everything else is current. */
const sessionOrigins: Origins = section => (section.source.startsWith("api/") ? "reconstructed" : "current");

/**
 * Reads an existing session through a read-only transport: no probe, writes or cleanup. Measured
 * values come from the session's steps; without steps they are unavailable.
 */
export const sessionSnapshot = Effect.fnUntraced(function* (get: Get, office: string, home: string, sessionID: string, configMcp: ReadonlyMap<string, string>, server?: string) {
  const session = yield* read(get, Session, `/api/session/${sessionID}`);
  const [info, usage, stored, raw, messages] = yield* Effect.all([
    read(get, Info, "/api/info"),
    read(get, Usage, usagePath(sessionID, true)),
    read(get, Entries, `/api/experimental/session/${sessionID}/instructions/entries`),
    read(get, Raw, `/api/experimental/session/${sessionID}/context/raw`),
    storedMessages(get, sessionID),
  ]);
  const directory = session.data.location.directory;
  const evidence = yield* gatherEvidence(get, office, home, directory, configMcp);
  const data = usage.data;
  // Bucket items are only each bucket's largest few; bucket totals and the raw index are complete.
  // The raw index's system and tool parts are the initial context, by bucket; the rest of a bucket is history.
  const initial = new Map<string, number>();

  for (const part of raw.data.parts) {
    if (part.slot === "system" || part.slot === "tools") {
      initial.set(part.category, (initial.get(part.category) ?? 0) + part.tokens);
    }
  }
  const initialTotal = [...initial.values()].reduce((sum, tokens) => sum + tokens, 0);
  const history = data.buckets.flatMap(bucket => {
    const tokens = bucket.tokens - (initial.get(bucket.id) ?? 0);

    return tokens > 0 ? [{ category: bucket.id, tokens }] : [];
  }).sort((a, b) => b.tokens - a.tokens);
  const listing = initial.get("skills") ?? 0;
  const accounting = account(sections(data), initialTotal, evidence, sessionOrigins);
  const advertisements = new Map(accounting.contributions.filter(item => item.kind === "skill advertisement").map(item => [item.name, item.id]));
  const turn = firstTurn(messages.messages, messages.complete ? undefined : messagePage * messagePages, raw.data.parts.map(part => ({ tokens: part.tokens, messageID: part.ref?.messageID })), id => skillOwner(evidence, evidence.skills.find(skill => skill.id === id || skill.name === id)), skill => advertisements.get(skill));
  const loaded = new Map<string, Array<string>>();

  for (const item of turn.contributions) {
    for (const advertisement of item.related) {
      loaded.set(advertisement, [...(loaded.get(advertisement) ?? []), item.id]);
    }
  }
  const linked = (items: ReadonlyArray<Contribution>) => items.map(item => {
    const bodies = loaded.get(item.id);

    return bodies === undefined ? item : { ...item, related: [...item.related, ...bodies] };
  });
  const rendered = new Map(data.prompt.system.flatMap(part => (part.source.startsWith("api/") ? [[part.source.slice(4), part] as const] : [])));
  const owners = new Map(accounting.contributions.filter(item => item.kind === "instruction entry").map(item => [item.name, item.owner]));
  // OpenCode frames each entry when it renders it, so a current rendering contains the stored value.
  const storedEntries = stored.data.map(entry => ({ key: entry.key, chars: entry.value.length, owner: owners.get(entry.key) ?? "unknown", rendered: rendered.get(entry.key)?.chars, current: rendered.get(entry.key)?.text?.includes(entry.value) }));
  const steps = data.steps;
  const truncated = steps.length >= stepReportLimit;
  const first = steps[0];
  const last = steps.at(-1);
  const cache = data.cache.session;
  const cumulative = cache.input + cache.cacheRead + cache.cacheWrite;
  const drivers = new Map<string, number>();

  for (const step of steps.slice(1)) {
    drivers.set(step.primary ?? "unlabelled", (drivers.get(step.primary ?? "unlabelled") ?? 0) + step.delta);
  }
  const model = session.data.model ?? undefined;
  const { system, tools } = split(accounting);

  return {
    summary: {
      kind: "session",
      sessionID,
      directory,
      model: model === undefined ? undefined : formatModel(model),
      opencode: info.version,
      estimate: {
        ...estimate(accounting),
        history,
        skills: { listing, loadedBodies: Math.max(0, (data.buckets.find(bucket => bucket.id === "skills")?.tokens ?? 0) - listing) },
      },
      measurements: {
        available: last !== undefined,
        latestPrompt: last === undefined ? undefined : data.window.measured,
        window: { limit: data.window.limit, compactionTrigger: data.window.compactionTrigger },
        compactions: data.compactionCount,
        period: data.compactionCount === 0 ? "whole session" : "active period after compaction",
        steps: { count: steps.length, reportLimit: stepReportLimit, truncated, first: first?.prompt, last: last?.prompt },
        provider: { cumulativePrompt: cumulative, uncachedInput: cache.input, cacheRead: cache.cacheRead, cacheWrite: cache.cacheWrite, readShare: cumulative === 0 ? undefined : cache.cacheRead / cumulative },
        growth: first === undefined || last === undefined || steps.length < 2 ? undefined : { total: last.prompt - first.prompt, from: truncated ? "first reported step" : "first step", drivers: [...drivers].flatMap(([source, tokens]) => (tokens > 0 ? [{ source, tokens }] : [])).sort((a, b) => b.tokens - a.tokens) },
      },
      inventory: inventory(accounting),
      instructions: {
        stored: storedEntries.map(({ current: _, ...entry }) => entry),
        drift: [
          ...storedEntries.filter(entry => entry.rendered === undefined).map(entry => `stored entry ${entry.key} is not in the prompt OpenCode builds now`),
          ...storedEntries.flatMap(entry => (entry.current === false ? [`stored entry ${entry.key} (${entry.chars} characters) differs from the ${entry.rendered} the prompt shows now`] : [])),
          ...[...rendered.keys()].flatMap(key => (stored.data.some(entry => entry.key === key) ? [] : [`entry ${key} is in the prompt but not stored in the session`])),
          ...storedEntries.filter(entry => entry.owner === "unknown").map(entry => `stored entry ${entry.key} is not traced to a plugin loaded now`),
        ],
      },
      provenance: { prompt: data.prompt.source === "live" ? "reconstructed" : "current", server },
      limitations: [
        "System sections and tools are rebuilt with today's definitions and stored entries: a reconstruction, not a recorded provider request.",
        "Step deltas are grouped by their primary source; they are not exact item costs.",
        "Provider counts cover the session's active period; package filters scope only the estimate.",
        `OpenCode reports at most the last ${stepReportLimit} steps; growth then starts at the first reported step, while cache totals still cover every step.`,
        `The first turn is read from at most the first ${messagePage * messagePages} stored messages.`,
        ...commonLimitations,
      ],
    },
    system: linked(system),
    tools,
    firstTurn: { state: turn.state, reason: turn.reason, contributions: turn.contributions },
    texts: new Map([...accounting.texts, ...turn.texts]),
  } satisfies Snapshot;
});

/** All of a snapshot's contributions, in section order: system, first turn, tools. */
export const contributionsOf = (snapshot: Snapshot) => [...snapshot.system, ...snapshot.firstTurn.contributions, ...snapshot.tools];