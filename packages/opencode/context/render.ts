// Terminal text and JSON for one snapshot: names, sizes and evidence by default. Text bodies appear
// only for an explicit --show, and then only the selected contributions, in OpenCode's order.
import type { Show, View } from "./args.ts";
import type { Contribution } from "./report.ts";
import type { Measurements, Snapshot, Summary } from "./read.ts";

const n = (value: number) => value.toLocaleString("en-US");

const signed = (value: number) => `${value < 0 ? "-" : "+"}${n(Math.abs(value))}`;

const percent = (part: number, whole: number) => (whole === 0 ? "-" : `${Math.round((part / whole) * 100)}%`);

const tilde = (path: string, home: string) => (home !== "" && (path === home || path.startsWith(`${home}/`)) ? `~${path.slice(home.length)}` : path);

/** Rows of cells, each column as wide as its widest cell; `right` columns align numbers. */
function table(rows: ReadonlyArray<ReadonlyArray<string>>, right: ReadonlySet<number> = new Set()): Array<string> {
  const widths = rows.reduce<Array<number>>((max, row) => row.map((cell, index) => Math.max(max[index] ?? 0, cell.length)), []);

  return rows.map(row => row.map((cell, index) => (right.has(index) ? cell.padStart(widths[index]) : cell.padEnd(widths[index]))).join("  ").trimEnd());
}

const ownerLabel = (owner: string, scope: string) => (scope === "built-in" && owner === "OpenCode" ? "OpenCode (built-in)" : owner);

/** A snapshot's contributions and estimate as one package sees them: its own spans, in order. */
export function scoped(snapshot: Snapshot, id: string | undefined) {
  const keep = (items: ReadonlyArray<Contribution>) => (id === undefined ? items : items.filter(item => item.owner === id));
  const system = keep(snapshot.system);
  const tools = keep(snapshot.tools);
  const turn = keep(snapshot.firstTurn.contributions);
  const detail = snapshot.summary.inventory.detail;

  return {
    system,
    tools,
    firstTurn: { state: snapshot.firstTurn.state, reason: snapshot.firstTurn.reason, contributions: turn },
    package: id === undefined
      ? undefined
      : {
          id,
          estimatedTokens: [...system, ...tools].reduce((sum, item) => sum + (item.estimatedTokens ?? 0), 0),
          observed: system.length + tools.length + turn.length > 0,
          plugin: detail.plugins.find(plugin => plugin.package === id),
          skills: detail.skills.filter(skill => skill.owner === id).map(skill => ({ id: skill.id, advertised: skill.advertised, bodyChars: skill.bodyChars, confidence: skill.confidence })),
          mcp: detail.mcp.filter(server => server.owner === id).map(server => {
            const space = detail.namespaces.find(found => found.name === server.name);

            return { name: server.name, status: server.status, confidence: server.confidence, evidence: server.evidence, tools: space?.tools, shown: space?.shown };
          }),
        },
  };
}

type Scoped = ReturnType<typeof scoped>;

const sectionItems = (view: Scoped, show: Show) => (show === "system" ? view.system : show === "tools" ? view.tools : view.firstTurn.contributions);

/** One JSON document: counts as numbers, contributions with IDs, text only for --show. */
export function json(snapshot: Snapshot, view: View): string {
  const filtered = scoped(snapshot, view.package);
  const shown = view.show === undefined ? undefined : sectionItems(filtered, view.show).map(item => ({ id: item.id, text: snapshot.texts.get(item.id) ?? null }));

  return JSON.stringify({
    ...snapshot.summary,
    package: filtered.package,
    contributions: { system: filtered.system, firstTurn: filtered.firstTurn, tools: filtered.tools },
    shown: shown === undefined ? undefined : { section: view.show, items: shown },
  }, null, 2);
}

function overview(summary: Summary): Array<string> {
  const local = summary.estimate.owners.filter(owner => owner.scope === "local").slice(0, 5);
  const left = table(summary.estimate.lifecycle.map(item => [item.name, n(item.tokens)]), new Set([1]));
  const right = ["Largest local contributors", ...table(local.map(owner => [owner.owner, `~${n(owner.tokens)}`]), new Set([1]))];
  const width = Math.max(...left.map(line => line.length)) + 5;
  const lines = Array.from({ length: Math.max(left.length, right.length) }, (_, index) => `${(left[index] ?? "").padEnd(width)}${right[index] ?? ""}`.trimEnd());

  return [...lines, "", `By scope: ${summary.estimate.scopes.map(scope => `${scope.scope} ${n(scope.tokens)}`).join(" · ")}`];
}

const inventoryLine = (summary: Summary) => `${summary.inventory.skills.advertised} of ${summary.inventory.skills.registered} skills advertised · ${summary.inventory.codeMode.shown} of ${summary.inventory.codeMode.tools} Code Mode tool schemas shown`;

const rowCells = (item: Contribution) => [item.kind, item.name, ownerLabel(item.owner, item.scope), `${item.confidence}: ${item.evidence}`, n(item.chars), n(item.estimatedTokens ?? 0)];

function verboseBlock(snapshot: Snapshot): Array<string> {
  const { summary } = snapshot;
  const detail = summary.inventory.detail;
  const largest = [...snapshot.system, ...snapshot.tools].sort((a, b) => (b.estimatedTokens ?? 0) - (a.estimatedTokens ?? 0)).slice(0, 15);

  return [
    "",
    "All owners",
    ...table(summary.estimate.owners.map(owner => [`  ${ownerLabel(owner.owner, owner.scope)}`, owner.scope, n(owner.tokens), percent(owner.tokens, summary.estimate.total)]), new Set([2, 3])),
    "",
    "Largest contributions",
    ...table([["  kind", "name", "owner", "evidence", "chars", "tokens"], ...largest.map(rowCells).map(([first, ...rest]) => [`  ${first}`, ...rest])], new Set([4, 5])),
    "",
    "Inventory",
    ...table(detail.plugins.map(plugin => [`  plugin ${plugin.id}`, plugin.status, plugin.package === undefined ? "not an office package" : `package ${plugin.package}`])),
    ...table(detail.mcp.map(server => {
      const space = detail.namespaces.find(found => found.name === server.name);

      return [`  MCP ${server.name}`, server.status, space === undefined ? "not in the catalog" : `${space.shown} of ${space.tools} schemas shown`, `${server.owner} (${server.confidence})`];
    })),
    ...table(detail.namespaces.filter(space => !space.mcp).map(space => [`  tools ${space.name}`, `${space.shown} of ${space.tools} schemas shown`])),
    `  skills: ${summary.inventory.skills.advertised} advertised of ${summary.inventory.skills.registered} registered; ${n(summary.inventory.skills.onDemandChars)} characters of bodies load on demand, outside the estimate`,
  ];
}

function packageBlock(view: Scoped, found: NonNullable<Scoped["package"]>, total: number, session: boolean): Array<string> {
  const items = [...view.system, ...view.tools];
  const lines = [
    `Package ${found.id}   ~${n(found.estimatedTokens)} of ${n(total)} tokens (${percent(found.estimatedTokens, total)})${session ? " of the initial context" : ""}`,
    `Plugin: ${found.plugin === undefined ? "none loaded" : `${found.plugin.id} (${found.plugin.status})`}`,
  ];

  if (items.length === 0) {
    lines.push("No observed contribution: nothing in this context is traced to it.");
  } else {
    lines.push("", ...table([["kind", "name", "evidence", "chars", "tokens"], ...items.map(item => [item.kind, item.name, `${item.confidence}: ${item.evidence}`, n(item.chars), n(item.estimatedTokens ?? 0)])], new Set([3, 4])));
  }

  return [
    ...lines,
    "",
    `Skills: ${found.skills.length} registered, ${found.skills.filter(skill => skill.advertised).length} advertised; ${n(found.skills.reduce((sum, skill) => sum + skill.bodyChars, 0))} characters of bodies load on demand`,
    ...found.mcp.map(server => `MCP ${server.name}: ${server.status}, ${server.tools === undefined ? "not in the catalog" : `${server.shown} of ${server.tools} tool schemas shown`} (${server.confidence}: ${server.evidence})`),
  ];
}

function sessionHead(summary: Summary, measured: Measurements, instructions: NonNullable<Summary["instructions"]>): Array<string> {
  const steps = measured.steps;
  const period = measured.compactions === 0 ? "whole session" : `active period after ${measured.compactions} compaction${measured.compactions === 1 ? "" : "s"}`;
  const provider = measured.provider;
  const history = summary.estimate.history ?? [];
  const historyTotal = history.reduce((sum, item) => sum + item.tokens, 0);
  const lines = !measured.available
    ? ["No measured steps: provider counts are unavailable."]
    : [
        `Latest prompt       ${n(measured.latestPrompt ?? 0)} of ${n(measured.window.limit)} (${percent(measured.latestPrompt ?? 0, measured.window.limit)})${measured.window.compactionTrigger === undefined ? "" : ` · compacts at ${n(measured.window.compactionTrigger)}`}`,
        steps.truncated
          ? `Steps               last ${steps.count} reported (OpenCode reports at most ${steps.reportLimit}; earlier steps of the ${period} are omitted) · first reported ${n(steps.first ?? 0)} · last ${n(steps.last ?? 0)}`
          : `Steps               ${steps.count} in the ${period} · first ${n(steps.first ?? 0)} · last ${n(steps.last ?? 0)}`,
        `Provider totals     ${period}${steps.truncated ? ", all steps" : ""}: cumulative prompt ${n(provider.cumulativePrompt)} (throughput, not occupancy) · uncached ${n(provider.uncachedInput)} · cache read ${n(provider.cacheRead)} (${percent(provider.cacheRead, provider.cumulativePrompt)}) · cache write ${n(provider.cacheWrite)}`,
      ];

  if (measured.growth !== undefined) {
    lines.push("", `Growth ${signed(measured.growth.total)} from the ${measured.growth.from} to the last; largest drivers by primary source:`, ...table(measured.growth.drivers.slice(0, 5).map(driver => [`  ${driver.source}`, signed(driver.tokens)]), new Set([1])));
  }

  return [
    ...lines,
    "",
    `Estimated now      ~${n(summary.estimate.total + historyTotal)} tokens: initial ~${n(summary.estimate.total)} + history ~${n(historyTotal)}`,
    `Skills             listing ~${n(summary.estimate.skills?.listing ?? 0)} in the initial context · bodies loaded into history ~${n(summary.estimate.skills?.loadedBodies ?? 0)}`,
    `Instructions       ${instructions.stored.length} stored entr${instructions.stored.length === 1 ? "y" : "ies"}; sections and tools below are rebuilt with today's definitions, not what earlier steps saw`,
    ...instructions.drift.map(line => `  drift: ${line}`),
  ];
}

/** The selected section's contributions with their text, in OpenCode's order; nothing else. */
function shownBlock(snapshot: Snapshot, view: Scoped, show: Show): Array<string> {
  const items = sectionItems(view, show);
  const lines = [`Showing ${show}${view.package === undefined ? "" : ` for ${view.package.id}`}: ${items.length} contribution${items.length === 1 ? "" : "s"}`];

  if (show === "first-turn" && view.firstTurn.state !== "available") {
    lines.push(`First turn ${view.firstTurn.state}: ${view.firstTurn.reason ?? ""}`);

    if (view.firstTurn.state !== "partial") {
      return lines;
    }
  }

  for (const item of items) {
    const text = snapshot.texts.get(item.id);

    lines.push(
      "",
      `── ${item.id}  ${item.parent} · ${item.kind} ${item.name} · ${ownerLabel(item.owner, item.scope)} (${item.confidence}) · ${item.origin} · ${n(item.chars)} chars${item.estimatedTokens === undefined ? "" : ` ~${n(item.estimatedTokens)}`}${item.related.length === 0 ? "" : ` · related ${item.related.join(", ")}`}`,
      text === undefined ? "[text unavailable]" : text === "" ? "[empty]" : text,
    );
  }

  return lines;
}

/** Terminal text for a snapshot. */
export function text(snapshot: Snapshot, view: View, home: string): string {
  const { summary } = snapshot;
  const filtered = scoped(snapshot, view.package);
  const head = summary.kind === "fresh"
    ? [`${tilde(summary.directory, home)}   ${summary.model ?? "model unknown"}   OpenCode ${summary.opencode}`, `Initial context     ~${n(summary.estimate.total)} tokens estimated · no model call`]
    : [`${summary.sessionID}   ${tilde(summary.directory, home)}   ${summary.model ?? "model unknown"}   OpenCode ${summary.opencode}`, ...(summary.measurements === undefined || summary.instructions === undefined ? [] : sessionHead(summary, summary.measurements, summary.instructions))];

  if (view.show !== undefined) {
    return [...head, "", ...shownBlock(snapshot, filtered, view.show)].join("\n");
  }

  if (filtered.package !== undefined) {
    return [...head, "", ...packageBlock(filtered, filtered.package, summary.estimate.total, summary.kind === "session"), ...(summary.kind === "session" ? ["Provider counts above are not scoped to this package."] : [])].join("\n");
  }
  const body = [...head, "", ...overview(summary), "", inventoryLine(summary)];

  if (summary.kind === "fresh") {
    body.push(summary.limitations[0]);
  }

  if (!view.verbose) {
    return [...body, "--package <id> for a breakdown · --verbose for all owners and inventory · --show system|tools for text"].join("\n");
  }
  const probe = summary.provenance.probe;

  return [
    ...body,
    ...(summary.estimate.history === undefined ? [] : ["", "History by category", ...table(summary.estimate.history.map(item => [`  ${item.category}`, n(item.tokens)]), new Set([1]))]),
    ...(summary.instructions === undefined ? [] : ["", "Stored instruction entries", ...table(summary.instructions.stored.map(entry => [`  ${entry.key}`, `${n(entry.chars)} chars`, entry.owner]))]),
    ...verboseBlock(snapshot),
    "",
    "Provenance",
    `  ${summary.provenance.prompt === "current" ? "current definitions" : "reconstructed with today's definitions and stored entries"}${summary.provenance.server === undefined ? "" : `; server ${summary.provenance.server}`}`,
    ...(probe === undefined ? [] : [
      `  probe ${probe.id} created with resume false and removed`,
      `  before prompt hooks: ~${n(probe.hooks.before.tokens)} tokens, ${n(probe.hooks.before.chars)} characters; after: ~${n(probe.hooks.after.tokens)} tokens, ${n(probe.hooks.after.chars)} characters`,
      ...probe.hooks.changed.map(change => `  hooks changed ${change.source} by ${signed(change.chars)} characters`),
    ]),
    ...(summary.kind === "session" ? [`  first turn: ${snapshot.firstTurn.state}${snapshot.firstTurn.reason === undefined ? "" : ` (${snapshot.firstTurn.reason})`}`] : []),
    "",
    "Limitations",
    ...summary.limitations.map(line => `  ${line}`),
  ].join("\n");
}