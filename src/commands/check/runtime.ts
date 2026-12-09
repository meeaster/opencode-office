import { Effect, Schema } from "effect";
import { Base64 } from "effect/encoding";
import { HttpClient } from "effect/http";
import { join } from "node:path";

import { executorImage, toolsFor } from "../../features/tools/runtime-pins.ts";
import { executorPort } from "../../lib/env.ts";
import { executorEnvFile, readEnvFile } from "../../office.ts";
import type { Office } from "../../office.ts";
import type { Stage } from "../../report/index.ts";
import { compose, runningPins } from "../compose.ts";
import { keyOrganization } from "../executor.ts";
import { anyFailure, messageOf } from "./context.ts";
import type { Context, Report } from "./context.ts";
import type { OfficeToolLookup } from "./host.ts";
import { accessChecks, gitChecks } from "./repository.ts";
import { getJson, rootSession, settle } from "./server.ts";
import type { servicesRunning } from "./services.ts";

const Info = Schema.Struct({ version: Schema.String });

/** The runtime checks; succeeds with the root session's skills and plugins when the server listed them. */
export const runtime = Effect.fn("check.runtime")(function* (office: Office, report: Report, run: Context, asked: { running: ReturnType<typeof servicesRunning>; lookup: OfficeToolLookup }, stage?: Pick<Stage, "detail">) {
  yield* stage?.detail("containers and Executor") ?? Effect.void;
  const running = yield* asked.running;
  // Only a shared gh login has hosts to check, the ones packages' declared repositories are on included.
  const declared = office.git?.credentials === "gh" ? yield* accessChecks(office, report) : [];

  if (!running.includes("executor")) {
    yield* report(true, "containers", `not running (start them with office up)`);
    yield* gitChecks(office, report, declared, asked.lookup);

    return undefined;
  }

  yield* report(true, "containers", `running: ${running.join(", ")}${office.opencode === undefined ? "" : ` (OpenCode on the host at ${office.opencode.url})`}`);
  yield* gitChecks(office, report, declared, asked.lookup);
  yield* runningImages(office, report);

  const port = yield* executorPort;

  const health = yield* settle(
    HttpClient.get(`http://127.0.0.1:${port}/health`).pipe(Effect.timeout("5 seconds"), Effect.map((response) => response.status)),
    (status) => status === 200,
  ).pipe(Effect.catch(error => Effect.succeed(String(error))));

  yield* report(health === 200, "Executor", health === 200 ? "ready" : `not ready (${health})`);

  if (health === 200) {
    yield* executorKey(office, report);
  }

  if (office.opencode === undefined) {
    return undefined;
  }

  const password = (yield* readEnvFile(join(office.state, "secrets.env"))).OPENCODE_PASSWORD;
  const auth = { authorization: `Basic ${Base64.encode(`opencode:${password}`)}` };
  const opencode = office.opencode.url;
  const hasToken = (yield* readEnvFile(executorEnvFile(office))).EXECUTOR_TOKEN !== undefined;
  const root = yield* rootSession(office, report, run, { auth, opencode, hasToken }, stage);

  yield* opencodeVersion(report, auth, opencode);

  return root;
});

/** Whether the running containers use the images of the applied versions. */
const runningImages = Effect.fnUntraced(function* (office: Office, report: Report) {
  const pins = yield* runningPins(office);

  const images = new Map(
    (yield* compose(office, ["ps", "--status", "running", "--format", "{{.Service}}\t{{.Image}}"], { capture: true }))
      .split("\n")
      .filter(Boolean)
      .map((line) => [line.slice(0, line.indexOf("\t")), line.slice(line.indexOf("\t") + 1)]),
  );

  const expected = new Map([["executor", executorImage(pins.executor)]]);
  const behind = [...expected].filter(([service, image]) => images.has(service) && images.get(service) !== image);
  yield* report(
    behind.length === 0,
    "running versions",
    behind.length === 0 ? `the containers run the applied versions (${toolsFor(office).map((tool) => `${tool} ${pins[tool].version}`).join(", ")})` : `${behind.map(([service, image]) => (images.get(service)?.startsWith("sha256:") ? `${service} runs an older build of ${image}` : `${service} runs ${images.get(service)}, not ${image}`)).join("; ")}; run office up`,
  );
});

/** Whether Executor accepts the office's key, which OpenCode and the office's services use. */
const executorKey = Effect.fnUntraced(function* (office: Office, report: Report) {
  yield* anyFailure(keyOrganization(office)).pipe(Effect.matchEffect({
    onSuccess: (organization) => report(organization !== undefined, "Executor key", organization === undefined ? `Executor accepts no key in ${executorEnvFile(office)}; office setup creates one` : `works, saved in ${executorEnvFile(office)}`),
    onFailure: (error) => report(false, "Executor key", messageOf(error)),
  }));
});

/** Reports the OpenCode server's version. */
const opencodeVersion = Effect.fnUntraced(function* (report: Report, auth: Record<string, string>, url: string) {
  yield* getJson(`${url}/api/info`, Info, auth).pipe(Effect.matchEffect({
    onSuccess: (info) => report(true, "OpenCode version", `the host's server runs ${info.version} (not pinned by office)`),
    onFailure: (error) => report(false, "OpenCode version", messageOf(error)),
  }));
});
