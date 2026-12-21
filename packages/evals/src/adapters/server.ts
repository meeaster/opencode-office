import { diagnosticSource } from "./diagnostic.ts";
import { evidenceCheck } from "./evidence.ts";
import { currentRoster, readAudits } from "./audits.ts";
import { judgeBaseline } from "./reference-report.ts";
import { buildDetail } from "./patches.ts";
import { reportRun } from "./questions.ts";
import { homedir, userInfo } from "node:os";
import { evalTemp } from "./lifecycle.ts";
import { evidence } from "./redaction.ts";
import { evalCatalog } from "./catalog.ts";
import { cachedUsage, machineReport, roomReport } from "./room.ts";
import type { QuestionCache } from "./questions.ts";
import { questionDetails } from "./questions.ts";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { resolved, within } from "./paths.ts";
import { extname, join } from "node:path";
import { createEvalApi, normalizeBasePath } from "../core/web-api.ts";
import type { EvalApiDeps } from "../core/web-api.ts";
import { files, readReview, loadAuditRuns, loadJob, listJobs, listRuns } from "./store.ts";
import { eventChannel } from "./events.ts";
import { object } from "../core/parse.ts";

// Older snapshots end at model completion, before verdict validation.
// Only join saved development failures by ID; never open holdout results.
function reportJobs(root: string) {
  const jobs = listJobs(root);
  for (const job of [...jobs.running, ...jobs.recent]) {
    if (job.kind !== "reference" || !job.eval) {
      continue;
    }
    const invalid = new Set<string>();
    for (const run of job.runIds) {
      const dir = join(root, "references", job.eval, "results", "dev", "runs", run, "attempts");
      for (const file of files(dir, ".json")) {
        try {
          const row = object(JSON.parse(readFileSync(join(dir, file), "utf8")));
          if (row.status === "invalid" && typeof row.sessionId === "string") {
            invalid.add(row.sessionId);
          }
        } catch {
          // A missing or unreadable attempt cannot override a recorded snapshot.
        }
      }
    }
    for (const session of job.sessions) {
      if (invalid.has(session.sessionId)) {
        session.status = "invalid";
      }
    }
  }
  return jobs;
}

function dependencies(officeDir: string, source: ReturnType<typeof diagnosticSource>): EvalApiDeps {
  const root = join(officeDir, "evals");
  const usage = cachedUsage();
  const cache: QuestionCache = new Map();
  return {
    filterMetadata: evidence,
    hostPaths: { office: officeDir, home: homedir(), user: userInfo().username, temp: evalTemp },
    evidenceWarning: () => evidenceCheck(root).warning,
    roster: () => currentRoster(root),
    audits: () => readAudits(root),
    baseline: () => {
      const selected = readAudits(root).find((a) => a.baseline)?.baseline;
      return selected ? judgeBaseline(root, selected) : null;
    },
    evals: (key) => evalCatalog(root, key),
    room: () => roomReport(root, undefined, usage),
    machine: () => machineReport(root),
    job: (key) => loadJob(root, key),
    jobs: () => reportJobs(root),
    questions: (target) => questionDetails(root, target, cache, source?.read),
    listRuns: () => listRuns(root),
    review: (run, t) => readReview(root, run, t),
    build: (runId, key) => {
      const run = reportRun(root, runId);
      return buildDetail(root, run, key, run.currentCases);
    },
    loadRun: (runId) => reportRun(root, runId),
    loadAllRuns: (ids, evalId) => loadAuditRuns(root, ids, evalId),
  };
}

const types = new Map([
  [".wasm", "application/wasm"],
  [".js", "application/javascript"],
  [".mjs", "application/javascript"],
  [".css", "text/css"],
  [".html", "text/html; charset=utf-8"],
  [".json", "application/json"],
  [".woff2", "font/woff2"],
  [".woff", "font/woff"],
  [".ttf", "font/ttf"],
  [".otf", "font/otf"],
]);

function acceptsGzip(request: Request) {
  return request.headers
    .get("Accept-Encoding")
    ?.split(",")
    .some((item) => {
      const [name, quality] = item
        .trim()
        .toLowerCase()
        .split(/\s*;\s*q\s*=\s*/);
      return name === "gzip" && (quality === undefined || Number(quality) > 0);
    });
}

type Viewer = { root: string; privatePaths: Array<string> };
function asset({ root, privatePaths }: Viewer, path: string) {
  try {
    const target = realpathSync(join(root, path));
    if (
      !within(root, target) ||
      privatePaths.some((p) => within(resolved(p), target)) ||
      !statSync(target).isFile()
    ) {
      return;
    }
    return Bun.file(target);
  } catch {
    return;
  }
}

async function staticResponse(
  request: Request,
  path: string,
  root: Viewer | undefined,
  prefix: string,
) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response(null, { status: 405 });
  }
  if (!path) {
    return new Response(null, { status: 308, headers: { Location: `${prefix}/` } });
  }
  let name: string;
  try {
    name = path === "/" ? "index.html" : decodeURIComponent(path.slice(1));
  } catch {
    return new Response(null, { status: 400 });
  }
  if (
    /[\\\0]/.test(name) ||
    name.split("/").some((part) => !part || part === "." || part === "..")
  ) {
    return new Response(null, { status: 400 });
  }
  const headers = new Headers({ "Cache-Control": "no-cache", "X-Content-Type-Options": "nosniff" });
  function revalidate(bytes: Uint8Array<ArrayBuffer>) {
    const tag = `W/"${new Bun.CryptoHasher("sha256").update(bytes).digest("hex")}"`;
    headers.set("ETag", tag);
    if (
      request.headers
        .get("If-None-Match")
        ?.split(/\s*,\s*/)
        .includes(tag)
    ) {
      return new Response(null, { status: 304, headers });
    }
    return new Response(gzip ? Bun.gzipSync(bytes) : bytes, { headers });
  }
  headers.set("Vary", "Accept-Encoding");
  const gzip = acceptsGzip(request) && extname(name) !== ".gz";
  if (gzip) {
    headers.set("Content-Encoding", "gzip");
  }
  if (!root && name === "index.html") {
    headers.set("Content-Type", "text/html; charset=utf-8");
    return revalidate(
      new TextEncoder().encode(
        `<!doctype html><html lang="en"><meta charset="utf-8"><title>Office Evals</title><h1>Office Evals</h1><p>The API is running. <a href="./api/health">Health</a> · <a href="./api/runs">Runs</a></p></html>`,
      ),
    );
  }
  const file = root && asset(root, name);
  if (!root || !file) {
    return new Response(null, { status: 404 });
  }
  const ext = extname(name).toLowerCase();
  headers.set("Content-Type", types.get(ext) ?? (file.type || "application/octet-stream"));
  if (!/^assets\/[a-f0-9]{64}\//.test(name)) {
    return revalidate(await file.bytes());
  }
  headers.set("Cache-Control", "public, max-age=31536000, immutable");
  if (gzip) {
    const compressed = asset(root, `${name}.gz`);
    return new Response(compressed ?? Bun.gzipSync(await file.bytes()), { headers });
  }
  return new Response(file, { headers });
}

function viewerRoot(path: string, privatePaths: Array<string>) {
  const web = resolved(path);
  for (const privatePath of privatePaths) {
    const restricted = resolved(privatePath);
    if (within(web, restricted) || within(restricted, web)) {
      throw Error("Viewer overlaps private references or audits");
    }
  }
  try {
    const real = realpathSync(path);
    if (!statSync(real).isDirectory()) {
      throw Error("Expected a web directory");
    }
    return { root: real, privatePaths };
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return;
    }
    throw error;
  }
}
export function startEvalServer({
  report,
  host = "127.0.0.1",
  serveHost = process.env.OFFICE_EVALS_SERVE_HOST,
  diagnostic = process.env.OFFICE_EVALS_DIAGNOSTIC,
  port = 8789,
  basePath,
  webDir,
  officeDir,
}: {
  report?: EvalApiDeps;
  host?: string;
  serveHost?: string;
  diagnostic?: string;
  port?: number;
  basePath?: string;
  webDir?: string;
  officeDir: string;
}) {
  if (host === "localhost") {
    host = "127.0.0.1";
  }
  if (host !== "127.0.0.1" && host !== "::1") {
    throw Error("Expected a loopback host");
  }
  const prefix = normalizeBasePath(basePath);
  const source = report ? undefined : diagnosticSource(diagnostic);
  const deps = report ?? dependencies(officeDir, source);
  const root =
    webDir === undefined
      ? undefined
      : viewerRoot(
          webDir,
          report?.simulation
            ? [officeDir]
            : [
                ...["references", "audits"].map((folder) => join(officeDir, "evals", folder)),
                ...(source ? [source.officeDir] : []),
              ],
        );
  if (root) {
    const version = () => {
      try {
        const file = asset(root, "build.json");
        if (file?.name) {
          const { buildId } = object(JSON.parse(readFileSync(file.name, "utf8")));
          if (typeof buildId === "string" && buildId) {
            return buildId;
          }
        }
      } catch {
        // A missing or malformed manifest must not invalidate an open viewer.
      }
      return undefined;
    };
    deps.version = version;
  }
  deps.events = eventChannel(root?.root, join(officeDir, "evals"), () => deps.version?.()).connect;
  const handler = createEvalApi(deps, prefix, serveHost);
  return Bun.serve({
    hostname: host,
    port,
    development: false,
    idleTimeout: 60,
    fetch(request) {
      return handler(request, (path) =>
        webDir !== undefined && !root
          ? new Response("Build the viewer and restart the Office Evals service.", {
              status: 503,
              headers: { "Cache-Control": "no-store" },
            })
          : staticResponse(request, path, root, prefix),
      );
    },
    error() {
      return new Response("Unable to serve file", { status: 500 });
    },
  });
}
