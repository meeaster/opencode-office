import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { Effect, FileSystem, Schema } from "effect";
import { PackageError } from "@office/core/sdk";
import type { Lifecycle, PackageServices } from "@office/core/sdk";
import { eventHub } from "./events.ts";
import { desktop } from "./handles.ts";
import { Port } from "./settings.ts";
import type { Settings } from "./settings.ts";

type Inputs = Lifecycle<typeof Settings.Type>;

const Connection = Schema.fromJsonString(Schema.Struct({
  port: Port,
  token: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  office: Schema.String,
}));

const readConnection = Effect.fnUntraced(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;

  return yield* Schema.decodeEffect(Connection)(yield* fs.readFileString(file)).pipe(
    Effect.mapError(() => new PackageError({ message: `invalid desktop connection file: ${file}` })),
  );
});

export const prepare = Effect.fn("desktop.prepare")(function* ({ machineData, office, settings }: Inputs) {
  const fs = yield* FileSystem.FileSystem;
  const file = join(machineData, "connection.json");

  yield* fs.makeDirectory(machineData, { recursive: true, mode: 0o700 });
  yield* fs.chmod(machineData, 0o700);
  const token = (yield* fs.exists(file)) ? (yield* readConnection(file)).token : randomBytes(32).toString("hex");
  const connection = { port: settings.port, token, office: office.name };

  yield* fs.writeFileString(file, `${JSON.stringify(connection)}\n`, { mode: 0o600 });
  yield* fs.chmod(file, 0o600);
});

const failure = (status: number, error: string) => Response.json({ error }, { status });

const listen = Effect.fn("desktop.listen")(function* ({ office, entries, settings, machineData }: Inputs) {
  const { port, token, office: name } = yield* readConnection(join(machineData, "connection.json"));

  if (port !== settings.port || name !== office.name) {
    return yield* new PackageError({ message: "desktop connection settings changed; run office sync" });
  }
  const run = Effect.runPromiseWith(yield* Effect.context<PackageServices>());
  const apis = entries(desktop.apis);
  const handlers = new Map(apis.map(({ owner, value }) => [owner, value.handle]));
  const events = yield* eventHub(office, new Map(apis.flatMap(({ owner, value }) => value.events ? [[owner, value.events]] : [])));
  const { host } = new URL(`http://127.0.0.1:${port}`);

  return yield* Effect.acquireRelease(
    Effect.try({
      try: () => Bun.serve({
        hostname: "127.0.0.1",
        port,
        development: false,
        idleTimeout: 60,
        fetch(request) {
          const origin = request.headers.get("origin");

          if (request.headers.get("host") !== host || (origin !== null && origin !== `http://${host}`)) {
            return failure(403, "Forbidden");
          }
          const { pathname } = new URL(request.url);

          if (request.method === "GET" && pathname === "/health") {
            return Response.json({ office: office.name, launcher: Number(process.env.OFFICE_DESKTOP_LAUNCHER_PID ?? process.pid) });
          }
          if (request.headers.get("authorization") !== `Bearer ${token}`) {
            return failure(401, "Unauthorized");
          }
          if (request.method !== "GET") {
            return Response.json({ error: "Desktop is read-only" }, { status: 405, headers: { Allow: "GET" } });
          }
          if (pathname === "/events") {
            return events(request.signal);
          }
          const match = /^\/api\/([^/]+)(\/.*)?$/.exec(pathname);
          const handle = match && handlers.get(match[1]);

          if (!handle) {
            return failure(404, "Not found");
          }

          return run(handle({ office, request, path: match[2] ?? "/" }), { signal: request.signal });
        },
        error() {
          return failure(500, "Desktop API request failed");
        },
      }),
      catch: error => new PackageError({ message: `cannot serve desktop API on ${host}: ${String(error)}` }),
    }),
    server => Effect.promise(() => server.stop(true)),
  );
});

export const serve = (inputs: Inputs) => Effect.scoped(Effect.andThen(listen(inputs), Effect.never));
