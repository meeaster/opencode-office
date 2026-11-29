import { join } from "node:path";
import { Effect } from "effect";

import { executorImage, toolsFor } from "../../features/tools/runtime-pins.ts";
import { httpClient } from "../../lib/http.ts";
import { ports } from "../../lib/ports.ts";
import { executorEnvFile, type Office, readEnvFile } from "../../office.ts";
import type { Stage } from "../../report/index.ts";
import { compose, runningPins } from "../compose.ts";
import { keyOrganization } from "../executor.ts";
import type { Context, Report, RootAnswer } from "./context.ts";
import { accessChecks, gitChecks } from "./repository.ts";
import { getJson, rootSession, settle } from "./server.ts";
import { servicesRunning } from "./services.ts";

/** The runtime checks; returns the root session's skills and plugins when the server listed them. */
export async function runtime(office: Office, report: Report, run: Context, stage?: Stage): Promise<RootAnswer | undefined> {
  stage?.detail("containers and Executor");
  const running = servicesRunning(office);
  // Only a shared gh login has hosts to check, the ones packages' declared repositories are on included.
  const declared = office.git?.credentials === "gh" ? await accessChecks(office, report) : [];

  if (!running.includes("executor")) {
    report(true, "containers", `not running (start them with office up)`);
    gitChecks(office, report, run.references, declared);

    return undefined;
  }

  report(true, "containers", `running: ${running.join(", ")} (OpenCode on the host at ${office.opencode.url})`);
  gitChecks(office, report, run.references, declared);
  runningImages(office, report);

  const port = ports();

  const health = await settle(
    () => fetch(`http://127.0.0.1:${port.executor}/health`, { signal: AbortSignal.timeout(5_000) }).then((response) => response.status),
    (status) => status === 200,
  ).catch(String);

  report(health === 200, "Executor", health === 200 ? "ready" : `not ready (${health})`);

  if (health === 200) await executorKey(office, report);

  const password = readEnvFile(join(office.state, "secrets.env")).OPENCODE_PASSWORD;
  const auth = { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}` };
  const opencode = office.opencode.url;
  const hasToken = readEnvFile(executorEnvFile(office)).EXECUTOR_TOKEN !== undefined;
  const root = await rootSession(office, report, run, { auth, opencode, hasToken }, stage);

  await opencodeVersion(report, auth, opencode);

  return root;
}

/** Whether the running containers use the images of the applied versions. */
function runningImages(office: Office, report: Report): void {
  const pins = runningPins(office);

  const images = new Map(
    compose(office, ["ps", "--status", "running", "--format", "{{.Service}}\t{{.Image}}"], { capture: true })
      .split("\n")
      .filter(Boolean)
      .map((line) => [line.slice(0, line.indexOf("\t")), line.slice(line.indexOf("\t") + 1)]),
  );

  const expected = new Map([["executor", executorImage(pins.executor)]]);
  const behind = [...expected].filter(([service, image]) => images.has(service) && images.get(service) !== image);

  report(
    behind.length === 0,
    "running versions",
    behind.length === 0 ? `the containers run the applied versions (${toolsFor(office).map((tool) => `${tool} ${pins[tool].version}`).join(", ")})` : `${behind.map(([service, image]) => (images.get(service)?.startsWith("sha256:") ? `${service} runs an older build of ${image}` : `${service} runs ${images.get(service)}, not ${image}`)).join("; ")}; run office up`,
  );
}

/** Whether Executor accepts the office's key, which OpenCode and the office's services use. */
async function executorKey(office: Office, report: Report): Promise<void> {
  try {
    const organization = await Effect.runPromise(keyOrganization(office).pipe(Effect.provide(httpClient)));

    report(organization !== undefined, "Executor key", organization === undefined ? `Executor accepts no key in ${executorEnvFile(office)}; office setup creates one` : `works, saved in ${executorEnvFile(office)}`);
  } catch (error) {
    report(false, "Executor key", error instanceof Error ? error.message : String(error));
  }
}

/** Reports the OpenCode server's version. */
async function opencodeVersion(report: Report, auth: Record<string, string>, url: string): Promise<void> {
  let info;

  try {
    info = await getJson<{ version: string }>(`${url}/api/info`, auth);
  } catch (error) {
    report(false, "OpenCode version", String(error));

    return;
  }

  report(true, "OpenCode version", `the host's server runs ${info.version} (not pinned by office)`);
}
