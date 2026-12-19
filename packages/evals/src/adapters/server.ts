import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { extname, join, relative, sep } from "node:path";
import { createEvalApi, normalizeBasePath } from "../core/web-api.ts";
import type { EvalApiDeps } from "../core/web-api.ts";
import { listRuns, loadRuns } from "./store.ts";

function dependencies(officeDir: string): EvalApiDeps {
  const root = join(officeDir, "evals");
  const profiles = join(root, "models");
  return {
    listRuns: () => listRuns(root),
    loadRun: (runId) => loadRuns(root, [runId])[0],
    loadAllRuns: (ids, suite) => loadRuns(root, ids, suite),
    listModels: () =>
      existsSync(profiles)
        ? readdirSync(profiles, { withFileTypes: true })
            .filter(
              (entry) =>
                entry.isFile() &&
                entry.name.endsWith(".md") &&
                entry.name.toLowerCase() !== "readme.md",
            )
            .map((entry) => entry.name.slice(0, -3))
            .sort()
        : [],
    readModel: (modelId) => readFileSync(join(profiles, `${modelId}.md`), "utf8"),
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

function asset(root: string, path: string) {
  try {
    const target = realpathSync(join(root, path));
    const rel = relative(root, target);
    if (rel === ".." || rel.startsWith(`..${sep}`) || !statSync(target).isFile()) {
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
  root: string | undefined,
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
  if (!root && name === "index.html") {
    headers.set("Content-Type", "text/html; charset=utf-8");
    return new Response(
      `<!doctype html><html lang="en"><meta charset="utf-8"><title>Office evaluations</title><h1>Office evaluations</h1><p>The API is running. <a href="./api/health">Health</a> · <a href="./api/runs">Runs</a></p></html>`,
      { headers },
    );
  }
  const file = root && asset(root, name);
  if (!root || !file) {
    return new Response(null, { status: 404 });
  }
  const ext = extname(name).toLowerCase();
  headers.set("Content-Type", types.get(ext) ?? (file.type || "application/octet-stream"));
  if ([".wasm", ".js", ".mjs", ".woff", ".woff2", ".ttf", ".otf"].includes(ext)) {
    headers.set("Cache-Control", "public, max-age=3600");
  }
  headers.set("Vary", "Accept-Encoding");
  if (acceptsGzip(request) && ext !== ".gz") {
    headers.set("Content-Encoding", "gzip");
    const compressed = asset(root, `${name}.gz`);
    return new Response(compressed ?? Bun.gzipSync(await file.bytes()), { headers });
  }
  return new Response(file, { headers });
}

export function startEvalServer({
  host = "127.0.0.1",
  port = 8789,
  basePath,
  webDir,
  officeDir,
}: {
  host?: string;
  port?: number;
  basePath?: string;
  webDir?: string;
  officeDir: string;
}) {
  const prefix = normalizeBasePath(basePath);
  const handler = createEvalApi(dependencies(officeDir), prefix);
  const root = webDir ? realpathSync(webDir) : undefined;
  if (root && !statSync(root).isDirectory()) {
    throw Error("Expected a web directory");
  }
  return Bun.serve({
    hostname: host,
    port,
    development: false,
    fetch(request) {
      return handler(request, (path) => staticResponse(request, path, root, prefix));
    },
    error() {
      return new Response("Unable to serve file", { status: 500 });
    },
  });
}
