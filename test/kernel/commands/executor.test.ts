import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ConfigProvider, Effect } from "effect";
import { OfficeError } from "../../../src/office.ts";

import { bootstrapExecutor, keyOrganization } from "../../../src/commands/executor.ts";
import { httpClient } from "../../../src/lib/http.ts";
import { expectOfficeError, failureOf, run } from "../../support/effect.ts";
import { resolveTools } from "../../../src/schema.ts";

const state = mkdtempSync(join(tmpdir(), "office-executor-"));
const tokenFile = join(state, "office-executor.env");

const office = {
  name: "proof", dir: state, state, opencode: undefined, git: undefined,
  plugins: [], packages: [], socketFirewall: true, tools: resolveTools({}),
};
const requests: Array<string> = [];
let status = 200;

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    requests.push(`${request.method} ${new URL(request.url).pathname}`);

    if (new URL(request.url).pathname === "/api/auth/self-host/config") {
      return Response.json({ setup: false });
    }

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
  rmSync(state, { recursive: true, force: true });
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
  writeFileSync(tokenFile, "EXECUTOR_TOKEN=fake-instance-token\n", { mode: 0o600 });
  status = 403;
  expect(await run(keyOrganization(office).pipe(Effect.provide(httpClient)))).toBeUndefined();

  status = 503;
  requests.length = 0;
  expect(await failureOf(bootstrapExecutor(office).pipe(Effect.provide(httpClient)))).toEqual(new OfficeError({ message: "Executor token check: HTTP 503; not creating a replacement token" }));
  expect(requests).toEqual(["GET /api/context"]);
});

test("a rejected token tries the implicit store, preserves explicit paths and stops before sign-in on failure", async () => {
  writeFileSync(tokenFile, "EXECUTOR_TOKEN=rejected\n", { mode: 0o600 });
  const file = join(state, "secrets/executor-owner.enc.json");
  mkdirSync(join(state, "secrets"));
  const recover = (executor_owner?: string) => failureOf(bootstrapExecutor({ ...office, secrets: { executor_owner } }).pipe(
    Effect.provide(httpClient),
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: {
      ...process.env, SOPS_AGE_KEY_FILE: join(state, "invalid-identity"),
    } })),
  ));
  requests.length = 0;
  expectOfficeError(await recover(), "Restore secrets/executor-owner.enc.json");
  writeFileSync(file, "fixture");
  expectOfficeError(await recover(), "age private identity must be outside the office");
  expectOfficeError(await recover("secrets/custom.enc.json"), "use sops to create secrets/custom.enc.json");
  expect(requests).toEqual(Array.from({ length: 3 }, () => ["GET /api/context", "GET /api/auth/self-host/config"]).flat());
  expect(readFileSync(file, "utf8")).toBe("fixture");
  expect(readFileSync(tokenFile, "utf8")).toBe("EXECUTOR_TOKEN=rejected\n");
});
