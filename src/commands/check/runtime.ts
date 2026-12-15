import { Effect, Schema } from "effect";
import { Base64 } from "effect/encoding";
import { join } from "node:path";

import { OfficeError, readEnvFile } from "../../office.ts";
import type { Office } from "../../office.ts";
import type { Stage } from "../../report/index.ts";
import { compose } from "../compose.ts";
import { anyFailure, messageOf } from "./context.ts";
import type { Context, Report } from "./context.ts";
import type { OfficeToolLookup } from "./host.ts";
import { gitChecks } from "./repository.ts";
import { getJson, rootSession } from "./server.ts";
import type { serviceStates } from "./services.ts";

const Info = Schema.Struct({ version: Schema.String });

/** The runtime checks; succeeds with the root session's skills and plugins when the server listed them. */
export const runtime = Effect.fn("check.runtime")(function* (office: Office, report: Report, run: Context, asked: { states: ReturnType<typeof serviceStates>; lookup: OfficeToolLookup }, stage?: Pick<Stage, "detail">) {
  yield* stage?.detail("containers") ?? Effect.void;
  yield* anyFailure(containers(office, report, asked.states)).pipe(Effect.catch(error => report(false, "containers", messageOf(error))));
  yield* gitChecks(office, report, office.git?.credentials === "gh" ? run.desired.access : [], asked.lookup);

  if (office.opencode === undefined) {
    return undefined;
  }

  const password = (yield* readEnvFile(join(office.state, "secrets.env"))).OPENCODE_PASSWORD;
  const auth = { authorization: `Basic ${Base64.encode(`opencode:${password}`)}` };
  const opencode = office.opencode.url;
  const root = yield* rootSession(office, report, run, { auth, opencode }, stage);

  yield* opencodeVersion(report, auth, opencode);

  return root;
});

const Project = Schema.fromJsonString(Schema.Struct({
  services: Schema.Record(Schema.String, Schema.Struct({ image: Schema.optionalKey(Schema.String), profiles: Schema.optionalKey(Schema.Array(Schema.String)) })),
}));

/** Compose resolves profiles, includes and owner overrides against the applied package files. */
const containers = Effect.fnUntraced(function* (office: Office, report: Report, services: ReturnType<typeof serviceStates>) {
  const states = yield* services;
  const config = yield* compose(office, ["config", "--format", "json", "--no-env-resolution"], { capture: true });
  if (!config) {
    return yield* report(true, "containers", "none configured");
  }
  // Compose's JSON can contain interpolated secrets. Keep it out of decoding errors.
  const { services: expected } = yield* Schema.decodeUnknownEffect(Project)(config).pipe(
    Effect.mapError(() => new OfficeError({ message: "Could not read the services from docker compose config" })),
  );
  // Office clears COMPOSE_PROFILES for both up and check.
  const active = Object.entries(expected).filter(([, service]) => !service.profiles?.length);
  const running = states.filter(row => row.state === "running");
  const stopped = active.flatMap(([name]) => {
    const rows = states.filter(row => row.name === name);
    return rows.length && rows.every(row => row.state === "running" || (row.state === "exited" && row.exit === "0")) ? [] : [name];
  });
  const summary = running.length ? `running: ${running.map(row => row.name).join(", ")}` : active.length ? "none running" : "none configured";
  yield* report(!stopped.length, "containers", summary + (stopped.length ? `; not running: ${stopped.join(", ")}; run office up` : ""));
  if (!running.length) {
    return;
  }

  const behind = running.flatMap(({ name, image: actual }) => {
    const image = expected[name]?.image;
    if (!image?.includes("@sha256:") || image === actual) {
      return [];
    }
    return [actual.startsWith("sha256:") ? `${name} runs an older build of ${image.split("@")[0]}` : `${name} runs ${actual}, not ${image}`];
  });
  yield* report(!behind.length, "running versions", behind.length ? `${behind.join("; ")}; run office up` : "running containers match the applied image pins");
});

/** Reports the OpenCode server's version. */
const opencodeVersion = Effect.fnUntraced(function* (report: Report, auth: Record<string, string>, url: string) {
  yield* getJson(`${url}/api/info`, Info, auth).pipe(Effect.matchEffect({
    onSuccess: (info) => report(true, "OpenCode version", `the host's server runs ${info.version} (not pinned by office)`),
    onFailure: (error) => report(false, "OpenCode version", messageOf(error)),
  }));
});
