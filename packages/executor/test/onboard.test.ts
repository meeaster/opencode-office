import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ConfigProvider, Effect, Schema } from "effect";
import type { OnboardQuestion } from "@office/core/sdk";
import { failureOf, run } from "../../../test/support/effect.ts";
import { recipient, sopsConfig, sopsDecrypt, sopsOffice } from "../../secrets/test/sops.fixture.ts";
import definition from "../office.ts";
import { settingsSchema } from "../settings.ts";
import { fakeExecutor } from "./fake-executor.ts";
import { fakeMachine } from "../../../test/support/host-machine.ts";

let dir: string;
let state: string;
let executor: ReturnType<typeof fakeExecutor>;
let fresh: boolean;
let created: boolean;
let contextStatus: number;
const email = "owner@example.org";
const file = "secrets/custom.enc.json";
const keyFile = () => join(state, "data/executor/office-executor.env");

beforeEach(async () => {
  ({ dir, state } = await sopsOffice("executor-"));
  fresh = true;
  created = false;
  contextStatus = 200;
  executor = fakeExecutor((path, request) => {
    if (path === "/api/context" && contextStatus !== 200) {
      return new Response("not ready", { status: contextStatus });
    }
    if (path === "/api/auth/self-host/config") {
      return Response.json({ setup: fresh });
    }
    if (path === "/api/auth/self-host/setup" || path === "/api/auth/sign-in/email") {
      created = existsSync(join(dir, file));
      fresh = false;
      return Response.json({}, { headers: { "set-cookie": "session=proof; Path=/" } });
    }
    if (request.headers.get("cookie") === "session=proof") {
      if (path === "/api/auth/organization/list") {
        return Response.json([{ name: "studio", id: "proof" }]);
      }
      if (path === "/api/auth/api-key/create") {
        return Response.json({ key: "fixture" });
      }
    }
  });
});

afterEach(async () => {
  await executor.stop();
  for (const path of [dir, state]) {
    rmSync(path, { recursive: true, force: true });
  }
});

function answers<Q extends OnboardQuestion>(question: Q, value: string): value is string & (Q extends { kind: "confirm" } ? boolean : string) {
  return question.kind === "text" && !question.validate?.(value);
}

function inputs() {
  const port = Number(new URL(executor.url).port);
  return {
    compose: readFileSync(join(import.meta.dir, "../compose.yaml"), "utf8"),
    office: { dir, name: "studio", launcher: "office" },
    settings: Schema.decodeUnknownSync(settingsSchema)({ port, owner_store: file }),
    machineData: join(state, "data/executor"),
    entries: () => [], updateExcluded: () => Effect.succeed([]),
    host: { timers: { set: () => Effect.succeed([]), clear: () => Effect.succeed([]), status: () => Effect.succeed([]) } },
    machine: fakeMachine(),
  };
}

function onboard(interactive = false, address = "", override = "") {
  return definition.onboard!({
    ...inputs(), interactive, progress: () => Effect.void,
    ask: question => interactive && answers(question, email) ? Effect.succeed(email) : Effect.die("unexpected prompt"),
  }).pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: { ...process.env, EXECUTOR_OWNER_EMAIL: address, EXECUTOR_TOKEN: override } })));
}

test.each([true, false])("fresh setup verifies encrypted recovery before creation, then reuses its key (interactive: %p)", async interactive => {
  const result = await run(onboard(interactive, interactive ? "" : email));
  expect(created).toBe(true);
  const { port } = inputs().settings;
  expect(result).toEqual({ nextSteps: [
    `Executor dashboard: http://localhost:${port}`,
    expect.stringContaining(`commit ${file} with .sops.yaml`),
    expect.stringContaining("office executor credentials"),
  ] });
  const saved = sopsDecrypt(dir, file);
  expect(saved.email).toBe(email);
  expect(readFileSync(join(dir, file), "utf8")).not.toContain(saved.password);
  expect(statSync(keyFile()).mode & 0o777).toBe(0o600);
  expect(readFileSync(keyFile(), "utf8")).toBe("EXECUTOR_TOKEN=fixture\nEXECUTOR_ORGANIZATION=proof\n");
  expect(JSON.parse(readFileSync(join(dir, ".office/executor/connection.json"), "utf8"))).toEqual({ url: `http://localhost:${port}`, envFile: keyFile() });
  const reveal = definition.commands!["executor credentials"].result!;
  expect(await run(reveal({ ...inputs(), args: ["--password-only"] }))).toEqual({ exact: saved.password });
  const before = executor.writes();
  await run(onboard());
  expect(executor.writes()).toEqual(before);
  expect(executor.requests.filter(line => line.endsWith("/framework/release"))).toHaveLength(1);
  if (interactive) {
    writeFileSync(keyFile(), "EXECUTOR_TOKEN=rejected\n");
  } else {
    rmSync(keyFile());
  }
  await run(definition.up!(inputs()));
  expect(executor.writes().slice(-2)).toEqual(["POST /api/auth/sign-in/email", "POST /api/auth/api-key/create"]);
  expect(existsSync(keyFile())).toBe(true);
});

test("unattended setup needs email on a fresh instance and preserves existing owners", async () => {
  expect((await failureOf(onboard())).message).toContain("EXECUTOR_OWNER_EMAIL");
  fresh = false;
  expect((await failureOf(onboard(false, email))).message).toContain(`restore ${file}`);
  expect(executor.writes()).toEqual([]);
});

test("an unavailable Executor must never trigger replacement of a working key", async () => {
  mkdirSync(inputs().machineData, { recursive: true });
  writeFileSync(keyFile(), "EXECUTOR_TOKEN=fixture\n");
  contextStatus = 503;
  expect((await failureOf(onboard())).message).toContain("HTTP 503");
  expect(executor.requests).toEqual(["GET /health", "GET /api/context"]);
});

test("a refused override stops setup before creating a key or changing the local login", async () => {
  expect((await failureOf(onboard(false, email, "rejected"))).message).toContain("refused EXECUTOR_TOKEN; unset it");
  expect(executor.requests).toEqual(["GET /health", "GET /api/context"]);
  expect(existsSync(keyFile())).toBe(false);
});

test("a blank override falls back to the local key, repairing its missing organization; a blank file key is absent", async () => {
  mkdirSync(inputs().machineData, { recursive: true });
  writeFileSync(keyFile(), "EXECUTOR_TOKEN=fixture\n");
  await run(onboard(false, "", "  "));
  expect(readFileSync(keyFile(), "utf8")).toBe("EXECUTOR_TOKEN=fixture\nEXECUTOR_ORGANIZATION=proof\n");
  writeFileSync(keyFile(), "EXECUTOR_TOKEN=  \n");
  expect((await failureOf(onboard())).message).toContain("EXECUTOR_OWNER_EMAIL");
  expect(executor.requests.filter(line => line === "GET /api/context")).toHaveLength(1);
});

test("a clone creates its fresh Executor owner from the committed login without prompting", async () => {
  await run(onboard(false, email));
  const login = readFileSync(join(dir, file), "utf8");
  rmSync(keyFile());
  fresh = true;
  created = false;
  await run(definition.up!(inputs()));
  expect(created).toBe(true);
  expect(executor.writes().slice(-2)).toEqual(["POST /api/auth/self-host/setup", "POST /api/auth/api-key/create"]);
  expect(readFileSync(join(dir, file), "utf8")).toBe(login);
  expect(readFileSync(keyFile(), "utf8")).toContain("EXECUTOR_TOKEN=fixture");
});

test("an unrecoverable recipient stops setup before creating either the login or the account", async () => {
  sopsConfig(dir, recipient(join(state, "other-host.txt")));
  expect((await failureOf(onboard(false, email))).message).toContain("SOPS recovery");
  expect(existsSync(join(dir, file))).toBe(false);
  expect(executor.writes()).toEqual([]);
});
