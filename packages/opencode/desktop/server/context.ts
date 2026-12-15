// Desktop's read-only context routes: the same engine the CLI uses, over Desktop's verified GET
// connection. Sessions outside the office answer as missing; summaries and the index carry no text;
// a detail returns only the requested contribution's own text.
import { homedir } from "node:os";
import { Effect, Schema } from "effect";
import { PackageError } from "@office/core/sdk";
import type { OfficeInfo } from "@office/core/sdk";
import { Active, parse, read, Session, SessionList } from "../../context/api.ts";
import type { Get } from "../../context/api.ts";
import { contributionsOf, sessionSnapshot } from "../../context/read.ts";
import { contributionId, placeOf } from "../../context/report.ts";
import { serverUnitName, unitState } from "../../unit-state.ts";
import type { Get as FetchGet } from "./api.ts";
import { connection } from "./local.ts";

const sessionPattern = /^ses_[A-Za-z0-9]{1,64}$/;

const listed = 50;

const responseLimit = 16_000_000;

const headers = { "Cache-Control": "no-store" };

const reply = (status: number, body: unknown) => Response.json(body, { status, headers });

const failure = (status: number, error: string) => reply(status, { error });

/** Desktop's verified fetch as the engine's read-only transport, with bounded size and time. */
export const readOnly = (get: FetchGet): Get => path => Effect.tryPromise({
  try: async signal => {
    const response = await get(path, signal);
    const text = await response.text();

    if (text.length > responseLimit) {
      throw new Error("oversized");
    }

    return { status: response.status, body: parse(text) };
  },
  catch: () => new PackageError({ message: `OpenCode did not answer GET ${path.split("?")[0]}` }),
}).pipe(Effect.timeoutOrElse({ duration: "20 seconds", orElse: () => Effect.fail(new PackageError({ message: `OpenCode did not answer GET ${path.split("?")[0]} in time` })) }));

const VerifiedInfo = Schema.Struct({ pid: Schema.Number });

/** The office's registered server, only when its unit, registration and listener agree, as the snapshot requires. */
export const verifiedGet = Effect.fnUntraced(function* (office: OfficeInfo) {
  const local = yield* connection(office).pipe(Effect.orElseSucceed(() => undefined));

  if (!local?.get || !local.pid) {
    return undefined;
  }
  const unit = yield* unitState(serverUnitName(office.name));

  if (unit.state !== "active" || unit.pid !== local.pid) {
    return undefined;
  }
  const get = readOnly(local.get);
  const info = yield* read(get, VerifiedInfo, "/api/info").pipe(Effect.orElseSucceed(() => undefined));

  return info?.pid === unit.pid ? get : undefined;
});

const insideOffice = (office: OfficeInfo, directory: string) => directory === office.dir || directory.startsWith(`${office.dir}/`);

const relativeLabel = (office: OfficeInfo, directory: string) => (directory === office.dir ? "." : directory.slice(office.dir.length + 1));

const stamp = (millis: number | undefined) => (millis === undefined ? undefined : new Date(millis).toISOString().slice(0, 16).replace("T", " "));

const sessions = Effect.fnUntraced(function* (office: OfficeInfo, get: Get) {
  const [list, active] = yield* Effect.all([read(get, SessionList, "/api/session?limit=200&order=desc"), read(get, Active, "/api/session/active")]);
  const rows = list.data.filter(session => !session.parentID && insideOffice(office, session.location.directory)).slice(0, listed);

  return {
    sessions: rows.map(session => {
      const location = relativeLabel(office, session.location.directory);
      const updated = session.time?.updated ?? session.time?.created;

      return {
        id: session.id,
        label: `${location} · ${stamp(updated) ?? session.id}`,
        location,
        model: session.model ? `${session.model.providerID}/${session.model.id}` : undefined,
        active: session.id in active.data,
        updated,
      };
    }),
    limit: listed,
  };
});

/** The selected session's snapshot, after checking it belongs to this office. */
const selected = Effect.fnUntraced(function* (office: OfficeInfo, get: Get, sessionID: string) {
  const session = yield* read(get, Session, `/api/session/${sessionID}`).pipe(Effect.orElseSucceed(() => undefined));

  if (session === undefined || !insideOffice(office, session.data.location.directory)) {
    return undefined;
  }

  return yield* sessionSnapshot(get, office.dir, homedir(), sessionID, new Map());
});

/**
 * Answers `/context/…` suffixes: the session list, one session's summary, its contribution index,
 * or one contribution's detail. `get` is the verified connection, or undefined when there is none.
 */
export const contextRoute = (office: OfficeInfo, path: string, get: Get | undefined) => Effect.gen(function* () {
  const parts = path.split("/").slice(2);

  if (get === undefined) {
    return failure(503, "OpenCode is not verified for this office");
  }

  if (parts.length === 1 && parts[0] === "sessions") {
    return reply(200, yield* sessions(office, get));
  }
  const [sessionID, child, id, ...rest] = parts;

  if (sessionID === undefined || rest.length > 0 || (child !== undefined && child !== "sections") || (child === "sections" && parts.length === 3 && id === "")) {
    return failure(404, "Not found");
  }

  if (!sessionPattern.test(sessionID) || (id !== undefined && !contributionId.test(id))) {
    return failure(400, "Invalid identifier");
  }
  const snapshot = yield* selected(office, get, sessionID);

  if (snapshot === undefined) {
    return failure(404, "No such session in this office");
  }

  if (child === undefined) {
    return reply(200, { ...snapshot.summary, firstTurn: { state: snapshot.firstTurn.state, reason: snapshot.firstTurn.reason } });
  }

  if (id === undefined) {
    return reply(200, { sessionID, system: snapshot.system, firstTurn: snapshot.firstTurn, tools: snapshot.tools });
  }
  const all = contributionsOf(snapshot);
  const found = all.find(item => item.id === id);

  if (found === undefined) {
    return all.some(item => placeOf(item.id) === placeOf(id)) ? failure(409, "The session's context changed; reload the sections") : failure(404, "No such contribution");
  }
  const text = snapshot.texts.get(id);

  return reply(200, { sessionID, contribution: found, availability: text === undefined ? "unavailable" : text === "" ? "empty" : "available", text: text ?? null });
}).pipe(Effect.catchTag("PackageError", error => Effect.succeed(failure(502, error.message))));