import { join } from "node:path";
import { Effect, FileSystem, Schema } from "effect";
import { folder, parseWorkflow, sharedFolder, skillLocation } from "../../workflow.ts";

const json = (data: unknown, status = 200) => Response.json(data, { status, headers: { "cache-control": "no-store" } });
const missing = () => json({ error: "Workflow, run or session not found." }, 404);
const segment = /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/;

const kind = Effect.fnUntraced(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;

  return yield* fs.lstat(path).pipe(
    Effect.map(info => info.type),
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)),
  );
});

const read = Effect.fnUntraced(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;

  return (yield* kind(path)) === "File" ? yield* fs.readFileString(path) : null;
});

const workflow = Effect.fnUntraced(function* (root: string, id: string) {
  if (!segment.test(id) || id === sharedFolder || (yield* kind(join(root, id))) !== "Directory") {
    return;
  }
  const dir = join(root, id);

  if ((yield* kind(join(dir, "skill"))) !== "Directory") {
    return;
  }
  const text = yield* read(join(root, skillLocation(id, false).file));

  if (text === null) {
    return;
  }
  const { name, description, approval } = parseWorkflow(id, text);

  return { id, name, description: description ?? null, approval };
});

const runFile = /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d\.\d{3}Z_([\w-]+)\.json$/;
const rows = Schema.Array(Schema.JsonObject);
const Header = Schema.Struct({
  version: Schema.Literal(1), runId: Schema.String, workflow: Schema.String, sessionId: Schema.String,
  status: Schema.Literals(["running", "completed", "failed", "cancelled", "interrupted"]),
  startedAt: Schema.String, finishedAt: Schema.NullOr(Schema.String), durationMs: Schema.NullOr(Schema.Number),
  summary: Schema.JsonObject,
});
const Run = Schema.Struct({
  ...Header.fields, capture: Schema.JsonObject, revision: Schema.JsonObject,
  byModel: rows, byRole: rows, executions: rows, requests: rows, tools: rows, rates: rows, compactions: rows,
});
const decodeRun = Schema.decodeUnknownEffect(Schema.fromJsonString(Run));
const decodeHeader = Schema.decodeUnknownEffect(Schema.fromJsonString(Header));

const history = Effect.fnUntraced(function* (root: string, id: string, selection: "latest" | "all" | { runId: string }) {
  const fs = yield* FileSystem.FileSystem;
  const dir = join(root, id, "runs");
  const runs = [];

  if ((yield* kind(dir)) === "Directory") {
    for (const file of (yield* fs.readDirectory(dir)).toSorted().reverse()) {
      const key = runFile.exec(file)?.[1];

      if (!key || (typeof selection === "object" && key !== selection.runId)) {
        continue;
      }
      const text = yield* read(join(dir, file));

      if (text === null) {
        continue;
      }
      const run = yield* (typeof selection === "object" ? decodeRun(text) : decodeHeader(text));

      if (run.workflow === id && run.runId === key) {
        runs.push(run);
        if (selection !== "all") {
          break;
        }
      }
    }
  }
  return runs;
});

function brief({ runId, sessionId, status, startedAt, finishedAt, durationMs, summary }: typeof Header.Type) {
  return { runId, sessionId, status, startedAt, finishedAt, durationMs, summary };
}

function redact(value: Schema.Json): Schema.Json {
  if (Array.isArray(value)) {
    return value.map(redact);
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [
      key, /secret|password|passwd|token|credential|authorization|cookie|api[_-]?key|private[_-]?key/i.test(key) ? "[redacted]" : redact(item),
    ]));
  }
  return value;
}

export const workflowsApi = Effect.fn("workflows.desktop")(function* (dir: string, method: string, path: string) {
  const fs = yield* FileSystem.FileSystem;
  const root = join(dir, folder);
  const exists = (yield* kind(root)) === "Directory";

  if (method !== "GET") {
    return json({ error: "Method not allowed." }, 405);
  }
  if (path === "/") {
    const workflows = [];

    for (const id of exists ? (yield* fs.readDirectory(root)).toSorted() : []) {
      const item = yield* workflow(root, id);

      if (item) {
        const [last] = yield* history(root, id, "latest");

        workflows.push({ ...item, latest: last ? brief(last) : null });
      }
    }
    return json({ workflows });
  }

  const match = /^\/([^/]+)(?:\/runs\/([^/]+))?$/.exec(path);

  if (!match || !exists) {
    return missing();
  }
  const [, id, key] = match;
  const item = yield* workflow(root, id);

  if (!item) {
    return missing();
  }
  if (key) {
    const [run] = yield* history(root, id, { runId: key });

    return run ? json(run) : missing();
  }
  const file = (name: string) => read(join(root, id, name));
  const config = yield* file("config.json");

  return json({
    ...item, readme: yield* file("README.md"), journal: yield* file("journal.md"),
    config: config === null ? null : redact(yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.JsonObject))(config)),
    runs: (yield* history(root, id, "all")).map(brief),
  });
}, effect => effect.pipe(Effect.catch(() => Effect.succeed(json({ error: "Could not read workflow files." }, 500)))));
