// One accounting pass over the sections OpenCode reports: split each section by its rendered spans,
// give each span an owner with the evidence for it, and divide the section's estimated tokens by
// character share. Each span becomes an addressable contribution; inventory is counted beside the
// budget, never added to it. Text stays in the returned `texts` map for explicit inspection only.
import { createHash } from "node:crypto";
import { relative, sep } from "node:path";

/** One system or tool section as OpenCode sized it, in OpenCode's order. */
export type Section = {
  readonly slot: "system" | "tools";
  readonly source: string;
  readonly label: string;
  readonly chars: number;
  readonly tokens: number;
  readonly text?: string;
};

export type Scope = "built-in" | "local" | "global" | "user" | "unknown";

export type Confidence = "confirmed" | "inferred" | "unknown";

export type Origin = "stored" | "current" | "reconstructed" | "unknown";

export type Lifecycle = "Discovery listings" | "Plugin instructions" | "Tool definitions" | "Model and environment" | "AGENTS.md" | "Other" | "Unassigned";

export type Kind =
  | "instruction entry" | "skill advertisement" | "MCP instructions" | "catalog line" | "shown schemas" | "tool definition" | "AGENTS.md" | "harness" | "framing" | "unassigned"
  | "skill attachment" | "submitted text" | "attachment" | "synthetic addition" | "loaded skill";

export type Attribution = { readonly owner: string; readonly scope: Scope; readonly confidence: Confidence; readonly evidence: string };

/** One occurrence in one snapshot: `id` names it whatever the ranking, formatting or filter. */
export type Contribution = Attribution & {
  readonly id: string;
  readonly section: "system" | "tools" | "first-turn";
  readonly order: number;
  /** Where OpenCode placed it, such as `system[3] core/mcp-guidance` or `message msg_… part 1`. */
  readonly parent: string;
  readonly kind: Kind;
  readonly name: string;
  readonly source: string;
  readonly origin: Origin;
  readonly lifecycle?: Lifecycle;
  readonly chars: number;
  readonly estimatedTokens?: number;
  /** Whether its text can be shown: an attachment's bytes, for one, never are. */
  readonly text: "available" | "unavailable" | "empty";
  readonly related: ReadonlyArray<string>;
};

export type Plugin = { readonly id: string; readonly builtin: boolean; readonly status: string; readonly path?: string };

export type Skill = { readonly id: string; readonly name: string; readonly path: string; readonly bodyChars: number };

export type McpServer = { readonly name: string; readonly status: string };

/** What OpenCode and the office's delivered files say, for attribution: `bundles` holds each local plugin's code, by package, while the pass runs. */
export type Evidence = {
  readonly office: string;
  readonly home: string;
  readonly packages: ReadonlySet<string>;
  /** MCP servers a package's config entry sets, when the caller knows the office's registries. */
  readonly configMcp: ReadonlyMap<string, string>;
  readonly plugins: ReadonlyArray<Plugin>;
  readonly bundles: ReadonlyMap<string, string>;
  readonly skills: ReadonlyArray<Skill>;
  readonly mcp: ReadonlyArray<McpServer>;
};

export type Namespace = { readonly name: string; readonly tools: number; readonly shown: number; readonly mcp: boolean };

export type Inventory = {
  readonly skills: ReadonlyArray<{ readonly id: string; readonly bodyChars: number; readonly advertised: boolean } & Attribution>;
  readonly namespaces: ReadonlyArray<Namespace>;
  readonly mcp: ReadonlyArray<McpServer & Attribution>;
  readonly plugins: ReadonlyArray<Plugin & { readonly package?: string }>;
};

export type Accounting = {
  readonly total: number;
  readonly contributions: ReadonlyArray<Contribution>;
  readonly inventory: Inventory;
  /** Each contribution's text, by ID, for explicit inspection; never serialized. */
  readonly texts: ReadonlyMap<string, string>;
};

export const builtIn: Attribution = { owner: "OpenCode", scope: "built-in", confidence: "confirmed", evidence: "OpenCode's own section" };

const unknown = (evidence: string): Attribution => ({ owner: "unknown", scope: "unknown", confidence: "unknown", evidence });

export function lifecycleOf(section: Pick<Section, "slot" | "source">): Lifecycle {
  if (section.slot === "tools" || section.source.startsWith("tool/")) {
    return "Tool definitions";
  }

  if (section.source.startsWith("api/")) {
    return "Plugin instructions";
  }

  if (section.source === "core/instructions") {
    return "AGENTS.md";
  }

  if (["core/skill-guidance", "core/mcp-guidance", "core/codemode"].includes(section.source)) {
    return "Discovery listings";
  }

  return section.source.startsWith("core/") || section.source.startsWith("plugin/") ? "Model and environment" : "Other";
}

const inside = (parent: string, path: string) => {
  const rel = relative(parent, path);

  return rel !== "" && !rel.startsWith("..") && !rel.startsWith(sep) ? rel : undefined;
};

// The folders office delivers a package's files to, relative to the office root.
const deliveredFolders = [".opencode/plugins", ".office/runtime/plugins", ".office/packages"];

/** The package whose delivered folder holds `path`, when it is one of the office's packages. */
function deliveredOwner(evidence: Pick<Evidence, "office" | "packages">, path: string) {
  for (const folder of deliveredFolders) {
    const name = inside(`${evidence.office}/${folder}`, path)?.split(sep)[0];

    if (name !== undefined && evidence.packages.has(name)) {
      return { name, folder };
    }
  }
}

/** The package a local plugin belongs to: OpenCode loaded it from that package's delivered plugin folder. */
export function pluginPackage(evidence: Pick<Evidence, "office" | "packages">, plugin: Plugin) {
  const rest = plugin.path === undefined ? undefined : inside(`${evidence.office}/.opencode/plugins`, plugin.path);

  return rest !== undefined && !rest.includes(sep) && evidence.packages.has(rest) ? rest : undefined;
}

/** The one local plugin bundle naming `literal` as a quoted string; a name in several bundles proves nothing. */
function namedByOneBundle(evidence: Evidence, literal: string) {
  const quoted = [JSON.stringify(literal), `'${literal}'`];
  const found = [...evidence.bundles].flatMap(([name, code]) => (quoted.some(text => code.includes(text)) ? [name] : []));

  return found.length === 1 ? found[0] : undefined;
}

function localScope(evidence: Evidence, path: string): Scope {
  if (inside(evidence.office, path) !== undefined) {
    return "local";
  }

  return inside(evidence.home, path) === undefined ? "unknown" : "global";
}

export function skillOwner(evidence: Evidence, skill: Skill | undefined): Attribution {
  if (skill === undefined) {
    return unknown("not among the skills OpenCode lists now");
  }

  if (skill.path.startsWith("skill://")) {
    return { owner: "OpenCode", scope: "built-in", confidence: "inferred", evidence: "served by OpenCode (skill://)" };
  }
  const delivered = deliveredOwner(evidence, skill.path);

  if (delivered !== undefined) {
    return { owner: delivered.name, scope: "local", confidence: "confirmed", evidence: `file in ${delivered.folder}/${delivered.name}` };
  }
  const scope = localScope(evidence, skill.path);

  return { owner: scope === "local" ? "local skills" : scope === "global" ? "global skills" : "unknown", scope, confidence: "unknown", evidence: "skill file outside any package's delivered folder" };
}

export function mcpOwner(evidence: Evidence, name: string): Attribution {
  const configured = evidence.configMcp.get(name);

  if (configured !== undefined) {
    return { owner: configured, scope: "local", confidence: "confirmed", evidence: `config entry mcp.${name} from ${configured}` };
  }
  const named = namedByOneBundle(evidence, name);

  if (named !== undefined) {
    return { owner: named, scope: "local", confidence: "inferred", evidence: `only ${named}'s plugin names the server` };
  }

  return unknown("no known config entry or plugin names the server");
}

const builtinPlugin = (evidence: Evidence, name: string) => {
  const ids = new Set([name, name.replaceAll("_", "-")].flatMap(id => [`opencode.tool.${id}`, `opencode.${id}`]));

  return evidence.plugins.find(plugin => plugin.builtin && ids.has(plugin.id));
};

function toolOwner(evidence: Evidence, name: string): Attribution {
  const builtin = builtinPlugin(evidence, name);

  if (builtin !== undefined) {
    return { owner: "OpenCode", scope: "built-in", confidence: "inferred", evidence: `built-in plugin ${builtin.id}` };
  }
  const named = namedByOneBundle(evidence, name);

  return named === undefined ? unknown("no plugin is known to register it") : { owner: named, scope: "local", confidence: "inferred", evidence: `only ${named}'s plugin names the tool` };
}

const namespaceOwner = (evidence: Evidence, name: string) => (evidence.mcp.some(server => server.name === name) ? mcpOwner(evidence, name) : toolOwner(evidence, name));

function entryOwner(evidence: Evidence, key: string): Attribution {
  const plugin = evidence.plugins.find(found => !found.builtin && found.id === key);
  const owner = plugin === undefined ? undefined : pluginPackage(evidence, plugin);

  if (owner !== undefined) {
    return { owner, scope: "local", confidence: "inferred", evidence: `key matches ${owner}'s plugin ID` };
  }
  const named = namedByOneBundle(evidence, key);

  return named === undefined ? unknown("no plugin is known to set the entry") : { owner: named, scope: "local", confidence: "inferred", evidence: `only ${named}'s plugin names the key` };
}

/** A span of a section's text, in order; `text` is that span alone. */
type Span = Attribution & { readonly kind: Kind; readonly name: string; readonly chars: number; readonly text?: string };

const catalogLine = /^- (\S+) \((\d+) tools?, (none|\d+) shown\)/;

/** Code Mode's catalog: each namespace's line and the schemas shown under it, up to the next namespace or heading; the rest is framing. */
function catalogSpans(evidence: Evidence, text: string, namespaces: Array<Namespace>): Array<Span> {
  const spans: Array<Span> = [];
  let framing = "";
  let schemas: { name: string; owner: Attribution; text: string } | undefined;
  const flushSchemas = () => {
    if (schemas !== undefined && schemas.text !== "") {
      spans.push({ ...schemas.owner, kind: "shown schemas", name: schemas.name, chars: schemas.text.length, text: schemas.text });
    }
    schemas = undefined;
  };
  const flushFraming = () => {
    if (framing !== "") {
      spans.push({ ...builtIn, kind: "framing", name: "Code Mode", chars: framing.length, text: framing });
    }
    framing = "";
  };

  for (const line of text.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    const match = catalogLine.exec(line);

    if (match !== null) {
      flushSchemas();
      flushFraming();
      const owner = namespaceOwner(evidence, match[1]);

      namespaces.push({ name: match[1], tools: Number(match[2]), shown: match[3] === "none" ? 0 : Number(match[3]), mcp: evidence.mcp.some(server => server.name === match[1]) });
      spans.push({ ...owner, kind: "catalog line", name: match[1], chars: line.length, text: line });
      schemas = { name: match[1], owner, text: "" };
    } else if (line.startsWith("#")) {
      flushSchemas();
      framing += line;
    } else if (schemas !== undefined) {
      schemas.text += line;
    } else {
      framing += line;
    }
  }
  flushSchemas();
  flushFraming();

  return spans;
}

/** Blocks matched by `pattern`, in order, with the text between them as framing spans. */
function blockSpans(text: string, pattern: RegExp, framingName: string, span: (name: string, block: string) => Span): Array<Span> {
  const spans: Array<Span> = [];
  let at = 0;
  const framing = (until: number) => {
    if (until > at) {
      spans.push({ ...builtIn, kind: "framing", name: framingName, chars: until - at, text: text.slice(at, until) });
    }
  };

  for (const match of text.matchAll(pattern)) {
    framing(match.index);
    spans.push(span(match[1], match[0]));
    at = match.index + match[0].length;
  }
  framing(text.length);

  return spans;
}

function spansOf(evidence: Evidence, section: Section, advertised: Array<string>, namespaces: Array<Namespace>): Array<Span> | undefined {
  const text = section.text;

  if (text === undefined) {
    return;
  }

  switch (section.source) {
    case "core/skill-guidance":
      return blockSpans(text, /[ \t]*<skill>\s*<id>([^<]*)<\/id>[\s\S]*?<\/skill>\n?/g, "skill listing", (id, block) => {
        advertised.push(id);

        return { ...skillOwner(evidence, evidence.skills.find(skill => skill.id === id)), kind: "skill advertisement", name: id, chars: block.length, text: block };
      });
    case "core/mcp-guidance":
      return blockSpans(text, /[ \t]*<server name="([^"]*)">[\s\S]*?<\/server>\n?/g, "MCP guidance", (name, block) => ({ ...mcpOwner(evidence, name), kind: "MCP instructions", name, chars: block.length, text: block }));
    case "core/codemode":
      return catalogSpans(evidence, text, namespaces);
    default:
      return;
  }
}

/** The whole section's owner, when it isn't split into spans. */
function sectionOwner(evidence: Evidence, section: Section): Span {
  const whole = { chars: section.chars, name: section.label, text: section.text };

  if (section.source.startsWith("api/")) {
    const key = section.source.slice("api/".length);

    return { ...entryOwner(evidence, key), kind: "instruction entry", ...whole, name: key };
  }

  if (section.source.startsWith("tool/")) {
    return { ...toolOwner(evidence, section.source.slice("tool/".length)), kind: "tool definition", ...whole };
  }

  if (section.source === "core/instructions") {
    const scope = localScope(evidence, section.label);

    return { owner: scope === "global" ? "global AGENTS.md" : scope === "local" ? "AGENTS.md" : "unknown", scope, confidence: scope === "unknown" ? "unknown" : "confirmed", evidence: "instruction file path", kind: "AGENTS.md", ...whole };
  }

  if (section.source.startsWith("core/") || section.source.startsWith("plugin/")) {
    return { ...builtIn, kind: "harness", ...whole };
  }

  return { ...unknown(`section source ${section.source}`), kind: "framing", ...whole };
}

/** Splits `total` across `weights` in proportion, the largest remainders taking the rounding. */
export function allocate(total: number, weights: ReadonlyArray<number>): Array<number> {
  const sum = weights.reduce((a, b) => a + b, 0);

  if (sum === 0) {
    return weights.map((_, index) => (index === 0 ? total : 0));
  }
  const exact = weights.map(weight => (total * weight) / sum);
  const shares = exact.map(Math.floor);
  const order = exact.map((value, index) => ({ index, rest: value - Math.floor(value) })).sort((a, b) => b.rest - a.rest || a.index - b.index);

  for (let left = total - shares.reduce((a, b) => a + b, 0), at = 0; left > 0; left--, at++) {
    shares[order[at % order.length].index]++;
  }

  return shares;
}

/** A short fingerprint of what an ID names, so a changed context never resolves to a different part. */
export const fingerprint = (...parts: ReadonlyArray<string | number>) => createHash("sha256").update(parts.join("\u0000")).digest("hex").slice(0, 10);

export const contributionId = /^[a-z][a-z0-9_.-]{1,160}$/i;

/** The part of an ID before its fingerprint: where the occurrence is, not what it holds. */
export const placeOf = (id: string) => id.slice(0, id.lastIndexOf("-"));

/** How OpenCode builds each section in this snapshot: current definitions, or stored entries rendered with them. */
export type Origins = (section: Section) => Origin;

/**
 * Splits each section once, allocates its tokens, and keeps what the sections don't explain as an
 * explicit residual of `budget`. Contributions follow OpenCode's order.
 */
export function account(sections: ReadonlyArray<Section>, budget: number, evidence: Evidence, origin: Origins): Accounting {
  const contributions: Array<Contribution> = [];
  const texts = new Map<string, string>();
  const advertised: Array<string> = [];
  const namespaces: Array<Namespace> = [];
  const position = { system: 0, tools: 0 };
  const order = { system: 0, tools: 0 };

  for (const section of sections) {
    const index = position[section.slot]++;
    const lifecycle = lifecycleOf(section);
    const found = spansOf(evidence, section, advertised, namespaces);
    const spans = found === undefined || found.length === 0 ? [sectionOwner(evidence, section)] : found;
    const tokens = allocate(section.tokens, spans.map(span => span.chars));
    const parent = `${section.slot}[${index}] ${section.source}`;

    spans.forEach((span, at) => {
      const place = `${section.slot === "system" ? "s" : "t"}${index}.${at}`;
      const id = `${place}-${fingerprint(section.source, span.kind, span.name, span.chars, span.text ?? "")}`;
      const { text, ...attribution } = span;

      contributions.push({ ...attribution, id, section: section.slot, order: order[section.slot]++, parent, source: section.source, origin: origin(section), lifecycle, estimatedTokens: tokens[at], text: text === undefined ? "unavailable" : text === "" ? "empty" : "available", related: [] });

      if (text !== undefined) {
        texts.set(id, text);
      }
    });
  }
  const sized = contributions.reduce((sum, item) => sum + (item.estimatedTokens ?? 0), 0);

  if (budget !== sized) {
    contributions.push({ ...unknown("OpenCode's total less its sections"), id: `r0-${fingerprint(budget, sized)}`, section: "system", order: order.system++, parent: "estimate", source: "estimate", kind: "unassigned", name: "unassigned", origin: "unknown", lifecycle: "Unassigned", chars: 0, estimatedTokens: budget - sized, text: "unavailable", related: [] });
  }

  return {
    total: budget,
    contributions,
    texts,
    inventory: {
      skills: evidence.skills.map(skill => ({ id: skill.id, bodyChars: skill.bodyChars, advertised: advertised.includes(skill.id), ...skillOwner(evidence, skill) })),
      namespaces,
      mcp: evidence.mcp.map(server => ({ ...server, ...mcpOwner(evidence, server.name) })),
      plugins: evidence.plugins.filter(plugin => !plugin.builtin).map(plugin => {
        const owner = pluginPackage(evidence, plugin);

        return owner === undefined ? plugin : { ...plugin, package: owner };
      }),
    },
  };
}

/** Token totals by a key, largest first. */
export function totals<K extends string>(items: ReadonlyArray<Contribution>, key: (item: Contribution) => K): Array<[K, number]> {
  const sums = new Map<K, number>();

  for (const item of items) {
    sums.set(key(item), (sums.get(key(item)) ?? 0) + (item.estimatedTokens ?? 0));
  }

  return [...sums].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}