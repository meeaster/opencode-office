// Reads a file OFFICE_TRACE wrote (one JSON line per ended span) and prints one trace as a tree by
// process, each span with its duration and self time, slowest children first, then where the wall
// time went: self time by span name, time in child programs by program, and each process.
// Usage: bin/trace-tree <file> [--min <ms>] [--trace <id>]; the trace is the newest by default.
import { readFileSync } from "node:fs";
import { Schema } from "effect";

const Line = Schema.Struct({
  name: Schema.String,
  traceId: Schema.String,
  spanId: Schema.String,
  parentSpanId: Schema.NullOr(Schema.String),
  startMs: Schema.Number,
  durationMs: Schema.Number,
  status: Schema.Literals(["ok", "failed", "interrupted"]),
  error: Schema.optional(Schema.Struct({ tag: Schema.String, message: Schema.String })),
  attributes: Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Number, Schema.Boolean])),
  pid: Schema.Number,
  role: Schema.String,
});

type Line = typeof Line.Type;

// A span's extent covers its descendants too: a child process or a forked fiber can outlast the span that started it.
type Node = { span: Line; children: Array<Node>; self: number; orphan: boolean; from: number; to: number };

export type Options = { min: number; trace?: string };

const decodeLine = Schema.decodeUnknownSync(Schema.fromJsonString(Line));

export function parseSpans(text: string): Array<Line> {
  return text.split("\n").filter(line => line.trim() !== "").map((line, index) => {
    try {
      return decodeLine(line);
    } catch (error) {
      throw new Error(`line ${index + 1}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  });
}

/** How much of `node`'s own span none of its children's extents covers; children that overlap count once. */
function selfTime(node: Node): number {
  const { startMs, durationMs } = node.span;
  const end = startMs + durationMs;
  const intervals = node.children.map(child => [Math.max(child.from, startMs), Math.min(child.to, end)] as const).filter(([from, to]) => to > from).toSorted((a, b) => a[0] - b[0]);
  let covered = 0;
  let reached = startMs;

  for (const [from, to] of intervals) {
    if (to <= reached) {
      continue;
    }
    covered += to - Math.max(from, reached);
    reached = to;
  }

  return Math.max(0, durationMs - covered);
}

function extend(node: Node): void {
  for (const child of node.children) {
    extend(child);
    node.from = Math.min(node.from, child.from);
    node.to = Math.max(node.to, child.to);
  }
  node.children.sort((a, b) => (b.to - b.from) - (a.to - a.from));
  node.self = selfTime(node);
}

/** The trees of `spans`: a span whose parent wasn't recorded hangs under its process's root span, or stands alone. */
function trees(spans: ReadonlyArray<Line>): Array<Node> {
  const nodes = new Map(spans.map((span): [string, Node] => [span.spanId, { span, children: [], self: 0, orphan: false, from: span.startMs, to: span.startMs + span.durationMs }]));
  const roots: Array<Node> = [];
  const processRoot = new Map<number, Node>();

  for (const node of nodes.values()) {
    if (node.span.name === "office" && typeof node.span.attributes["office.role"] === "string" && !nodes.has(node.span.parentSpanId ?? "")) {
      processRoot.set(node.span.pid, node);
    }
  }

  for (const node of nodes.values()) {
    const parent = nodes.get(node.span.parentSpanId ?? "");

    if (parent !== undefined) {
      parent.children.push(node);
      continue;
    }
    const root = processRoot.get(node.span.pid);

    if (root !== undefined && root !== node) {
      node.orphan = true;
      root.children.push(node);
    } else {
      roots.push(node);
    }
  }

  for (const root of roots) {
    extend(root);
  }

  return roots.toSorted((a, b) => a.span.startMs - b.span.startMs);
}

const ms = (value: number) => value.toFixed(1).padStart(9);

function label(span: Line): string {
  const { attributes } = span;
  const failed = span.status === "ok" ? "" : span.status === "interrupted" ? " [interrupted]" : ` [failed${span.error ? `: ${span.error.tag}: ${span.error.message.split("\n")[0]}` : ""}]`;

  if (span.name === "office" && typeof attributes["office.role"] === "string") {
    const start = attributes["office.processStartMs"];
    const startup = typeof start === "number" ? `, started ${(span.startMs - start).toFixed(1)} ms before this span` : "";

    return `${["office", attributes["office.command"]].filter(Boolean).join(" ")} (${attributes["office.role"]}, pid ${span.pid}${startup})${failed}`;
  }

  if (typeof attributes["process.command"] === "string") {
    return `${span.name} ${attributes["process.command"]} ${attributes["process.args"] ?? ""}`.trimEnd() + failed;
  }
  const shown = Object.entries(attributes).filter(([key]) => !key.startsWith("code.")).map(([key, value]) => `${key}=${String(value).slice(0, 80)}`);

  return `${span.name}${shown.length ? ` {${shown.join(", ")}}` : ""}${failed}`;
}

function render(node: Node, depth: number, min: number, out: Array<string>): number {
  out.push(`${ms(node.span.durationMs)} ${ms(node.self)}  ${"  ".repeat(depth)}${node.orphan ? "(parent not recorded) " : ""}${label(node.span)}`);
  let hidden = 0;

  for (const child of node.children) {
    if (child.to - child.from < min) {
      hidden += 1 + count(child);
    } else {
      hidden += render(child, depth + 1, min, out);
    }
  }

  return hidden;
}

const count = (node: Node): number => node.children.reduce((sum, child) => sum + 1 + count(child), 0);

function walk(node: Node, each: (node: Node) => void) {
  each(node);

  for (const child of node.children) {
    walk(child, each);
  }
}

function table(title: string, header: string, rows: Array<Array<string>>): Array<string> {
  return ["", title, header, ...rows.map(row => row.join("  "))];
}

/** The report of one trace in `spans`: the newest, or the one `options.trace` names. */
export function traceTree(spans: ReadonlyArray<Line>, options: Options): string {
  const traceId = options.trace ?? spans.filter(span => span.parentSpanId === null).toSorted((a, b) => b.startMs - a.startMs)[0]?.traceId ?? spans.at(-1)?.traceId;

  if (traceId === undefined) {
    return "no spans";
  }
  const ofTrace = spans.filter(span => span.traceId === traceId);

  if (ofTrace.length === 0) {
    return `no spans of trace ${traceId}`;
  }
  const roots = trees(ofTrace);
  const start = Math.min(...ofTrace.map(span => span.startMs));
  const end = Math.max(...ofTrace.map(span => span.startMs + span.durationMs));
  const pids = new Set(ofTrace.map(span => span.pid));
  const out = [`trace ${traceId}: ${(end - start).toFixed(1)} ms of spans, ${ofTrace.length} spans in ${pids.size} process${pids.size === 1 ? "" : "es"}`, "", `${"total ms".padStart(9)} ${"self ms".padStart(9)}  span`];
  let hidden = 0;

  for (const root of roots) {
    hidden += render(root, 0, options.min, out);
  }

  if (hidden) {
    out.push(`(${hidden} span${hidden === 1 ? "" : "s"} under ${options.min} ms not shown)`);
  }
  const byName = new Map<string, { self: number; count: number }>();
  const byProgram = new Map<string, { total: number; count: number; longest: number }>();
  const processes: Array<Node> = [];

  for (const root of roots) {
    walk(root, node => {
      const { span } = node;
      const program = span.attributes["process.command"];
      const key = typeof program === "string" ? `${span.name} ${program}` : span.name;
      const name = byName.get(key) ?? { self: 0, count: 0 };

      byName.set(key, { self: name.self + node.self, count: name.count + 1 });

      if (typeof program === "string") {
        const each = byProgram.get(program) ?? { total: 0, count: 0, longest: 0 };

        byProgram.set(program, { total: each.total + span.durationMs, count: each.count + 1, longest: Math.max(each.longest, span.durationMs) });
      }

      if (span.name === "office" && typeof span.attributes["office.role"] === "string") {
        processes.push(node);
      }
    });
  }

  out.push(
    ...table("Self time by span name (top 15)", `${"self ms".padStart(9)} ${"spans".padStart(6)}  name`, [...byName].toSorted((a, b) => b[1].self - a[1].self).slice(0, 15).map(([name, { self, count }]) => [ms(self), String(count).padStart(5), name])),
    ...table("Child programs (summed; runs that overlap count each)", `${"total ms".padStart(9)} ${"runs".padStart(6)} ${"longest".padStart(9)}  program`, [...byProgram].toSorted((a, b) => b[1].total - a[1].total).map(([program, { total, count, longest }]) => [ms(total), String(count).padStart(5), ms(longest), program])),
    ...table("Processes (startup: from the process's start to its span; in programs: its child programs but office, summed)", `${"span ms".padStart(9)} ${"startup".padStart(9)} ${"programs".padStart(9)}  process`, processes.toSorted((a, b) => a.span.startMs - b.span.startMs).map(({ span }) => {
      const started = span.attributes["office.processStartMs"];
      const programs = ofTrace.filter(each => each.pid === span.pid && typeof each.attributes["process.command"] === "string" && each.attributes["process.command"] !== "office").reduce((sum, each) => sum + each.durationMs, 0);

      return [ms(span.durationMs), typeof started === "number" ? ms(span.startMs - started) : "        ?", ms(programs), `${span.attributes["office.role"]} pid ${span.pid}: ${["office", span.attributes["office.command"]].filter(Boolean).join(" ")}`];
    })),
  );

  return out.join("\n");
}

/** The command line: a file, `--min <ms>` and `--trace <id>`. */
export function main(argv: ReadonlyArray<string>): number {
  const options: Options = { min: 0 };
  const files: Array<string> = [];
  let usable = true;

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];

    if (arg === "--min") {
      options.min = Number(argv[++index]);
    } else if (arg === "--trace") {
      options.trace = argv[++index];
    } else if (arg.startsWith("--")) {
      usable = false;
    } else {
      files.push(arg);
    }
  }
  const [file] = files;

  if (!usable || file === undefined || files.length > 1 || Number.isNaN(options.min)) {
    console.error("usage: bin/trace-tree <file> [--min <ms>] [--trace <id>]");

    return 2;
  }

  console.log(traceTree(parseSpans(readFileSync(file, "utf8")), options));

  return 0;
}
