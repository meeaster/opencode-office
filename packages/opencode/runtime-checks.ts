import { Effect, FileSystem, Schema } from "effect";
import { Base64 } from "effect/encoding";
import { join } from "node:path";
import { PackageError } from "@office/core/sdk";
import type { Lifecycle, OfficeInfo, Problem } from "@office/core/sdk";
import { describeOutside, scanOutside, sessionPlaces, shadowing, withLoaded } from "./outside.ts";
import type { Loaded, Provided } from "./outside.ts";
import { getJson, rootSession } from "./server-check.ts";
import type { Report, RootAnswer } from "./server-check.ts";
import { opencode } from "./handles.ts";
import type { Settings } from "./settings.ts";
import { clientLayer, connection } from "./request.ts";

/** The skills in the office root's project skill folders, by ID, each labelled with its path; links included. */
const officeSkills = Effect.fnUntraced(function* (office: OfficeInfo) {
  const fs = yield* FileSystem.FileSystem;
  const exists = (path: string) => fs.exists(path).pipe(Effect.orElseSucceed(() => false));
  const found = new Map<string, string>();

  for (const folder of [".agents/skills", ".opencode/skills"]) {
    const dir = join(office.dir, folder);

    if (!(yield* exists(dir))) {
      continue;
    }

    for (const id of (yield* fs.readDirectory(dir).pipe(Effect.mapError(error => new PackageError({ message: error.message })))).sort()) {
      if (!found.has(id) && (yield* exists(join(dir, id, "SKILL.md")))) {
        found.set(id, `the office's skill ${folder}/${id}`);
      }
    }
  }

  return found;
});

/**
 * What sessions load from outside the office, for information: never a failure. Skills and plugins
 * come from the server's answer when there is one, the rest from reading the session's home. The
 * one warning is an outside skill or plugin with the name of one the office provides.
 */
export const outsideSection = Effect.fn("check.outsideSection")(function* (office: OfficeInfo, report: Report, root: RootAnswer | undefined, info: (line: string) => Effect.Effect<void>, plugins: ReadonlySet<string>) {
  const places = yield* sessionPlaces(office);
  const onHost = (path: string) => places.fromSession(path);

  const loaded: Loaded | undefined =
    root === undefined
      ? undefined
      : {
          // Built-in and plugin-embedded skills have skill:// paths.
          skills: new Map(
            root.skills.flatMap((skill) => {
              const path = skill.path.includes("://") ? undefined : onHost(skill.path);

              return path === undefined ? [] : [[skill.id, path] as const];
            }),
          ),
          plugins: root.plugins.flatMap(({ id, source, state }) => {
            const path = source.type === "local" && source.path !== undefined ? onHost(source.path) : undefined;

            return path === undefined ? [] : [{ id, path, active: state.status === "active" }];
          }),
        };

  const scanned = yield* scanOutside(places);
  const items = loaded === undefined ? scanned : yield* withLoaded(scanned, loaded, office.dir);
  const lines = describeOutside(items, places.home);
  const source = loaded === undefined ? "read from the folders" : "skills and plugins as the server reports loading them, the rest read from the folders";

  if (lines.length === 0) {
    yield* info(`info outside the office: nothing in ${places.label} or above the office that sessions here load`);
  } else {
    yield* info(`info outside the office: sessions here also load these from ${places.label} or above the office (${source}); listed for information`);
  }

  for (const line of lines) {
    yield* info(`     - ${line}`);
  }

  const provided: Provided = {
    skills: yield* officeSkills(office),
    plugins: new Map([...plugins].map((name) => [name, `package ${name}'s plugin`])),
  };

  for (const warning of shadowing(items, provided, places.home, office.dir, loaded)) {
    yield* report("warn", "outside the office", warning);
  }
});

export const runtimeChecks = Effect.fn("opencode.runtimeChecks")(function* ({ office, entries, settings }: Lifecycle<typeof Settings.Type>) {
  const problems: Array<Problem> = [];
  const report: Report = (ok, name, detail) => Effect.sync(() => {
    problems.push({ level: ok === "warn" ? "warning" : ok ? "passed" : "failed", message: `${name}: ${detail}` });
  });
  const plugins = new Set(entries(opencode.plugins).map(row => row.owner));
  const root = office.opencode && (yield* Effect.gen(function* () {
    const { server, password } = yield* connection(office, settings.server?.listen_host);
    const auth = { authorization: `Basic ${Base64.encode(`opencode:${password}`)}` };
    const root = yield* rootSession(office, report, plugins, { auth, opencode: server });
    yield* getJson(`${server}/api/info`, Schema.Struct({ version: Schema.String }), auth).pipe(Effect.matchEffect({
      onSuccess: info => report(true, "OpenCode version", `the host's server runs ${info.version} (not pinned by office)`),
      onFailure: error => report(false, "OpenCode version", error.message),
    }));
    return root;
  }).pipe(Effect.catch(error => report(false, "root: OpenCode", error.message).pipe(Effect.as(undefined)))));
  yield* outsideSection(office, report, root, line => report(true, "outside", line), plugins);
  return problems;
}, Effect.provide(clientLayer));
