import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { OfficeError } from "../../../src/office.ts";

import { bootstrapExecutor, keyOrganization } from "../../../src/commands/executor.ts";
import { httpClient } from "../../../src/lib/http.ts";
import { failureOf, run } from "../../support/effect.ts";
import { readOffice } from "../../support/office.ts";

const state = mkdtempSync(join(tmpdir(), "office-executor-"));
const tokenFile = join(state, "office-executor.env");

writeFileSync(join(state, "office.yaml"), `name: proof\nopencode: { mode: host, url: http://127.0.0.1:49374 }\nstate: .\n`);

const office = await readOffice(state);
const requests: Array<string> = [];
let status = 200;

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    requests.push(`${request.method} ${new URL(request.url).pathname}`);

    if (request.headers.get("authorization") !== "Bearer fake-instance-token") {
      return new Response(null, { status: 401 });
    }

    return Response.json({ organization: "fake-organization" }, { status });
  },
});

const previousPort = process.env.EXECUTOR_PORT;

process.env.EXECUTOR_PORT = String(server.port);

afterAll(async () => {
  if (previousPort === undefined) {
    delete process.env.EXECUTOR_PORT;
  } else {
    process.env.EXECUTOR_PORT = previousPort;
  }

  await server.stop(true);
});

test("healthy setup rerun reuses its local key, saving its organization and writing Executor's address for the office plugin, without owner credentials or auth mutations", async () => {
  writeFileSync(tokenFile, "EXECUTOR_TOKEN=fake-instance-token\n", { mode: 0o600 });
  requests.length = 0;
  status = 200;
  await run(bootstrapExecutor(office).pipe(Effect.provide(httpClient)));
  expect(requests).toEqual(["GET /api/context"]);
  expect(readFileSync(tokenFile, "utf8")).toBe("EXECUTOR_TOKEN=fake-instance-token\nEXECUTOR_ORGANIZATION=fake-organization\n");
  expect(readFileSync(join(state, ".opencode/office-executor.url"), "utf8")).toBe(`http://localhost:${server.port}\n`);
});

test("an auth denial allows recovery but a service failure must not trigger replacement", async () => {
  status = 403;
  expect(await run(keyOrganization(office).pipe(Effect.provide(httpClient)))).toBeUndefined();

  status = 503;
  requests.length = 0;
  expect(await failureOf(bootstrapExecutor(office).pipe(Effect.provide(httpClient)))).toEqual(new OfficeError({ message: "Executor token check: HTTP 503; not creating a replacement token" }));
  expect(requests).toEqual(["GET /api/context"]);
});
