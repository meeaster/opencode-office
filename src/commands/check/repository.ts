import { Effect, FileSystem, Result } from "effect";
import { join } from "node:path";

import { describeIgnoredSkills, ignoredFolders, ignoredSkills } from "../../../packages/office/plugin/ignored-skills.ts";
import { hookNote, hookState } from "../../features/machine/hook.ts";
import { officeTool } from "../../features/tools/host-tools.ts";
import { changes, describeMove, readApplied, toolsFor, wantedPins } from "../../features/tools/runtime-pins.ts";
import { describeOutside, type Loaded, type Provided, scanOutside, sessionPlaces, shadowing, withLoaded } from "../../features/opencode/outside.ts";
import { ghLogin, githubHosts, gitHelper, isGhHelper, loginProblem } from "../../github.ts";
import { declaredAccess, type DeclaredAccess } from "../../loader/access.ts";
import { type Office, OfficeError, type Repository } from "../../office.ts";
import type { defaultPins } from "../../versions.ts";
import { plain, plainPromise } from "../../lib/plain.ts";
import { anyFailure, type Context, messageOf, type Report, type RootAnswer } from "./context.ts";

/** The versions office.yaml pins, whether office.lock matches, and what is pending. */
export const versionChecks = Effect.fn("check.versionChecks")(function* (office: Office, report: Report) {
  const tools = toolsFor(office);
  const list = (pins: typeof defaultPins) => tools.map((tool) => `${tool} ${pins[tool].version}`).join(", ");
  const read = yield* Effect.result(anyFailure(plain(() => wantedPins(office))));

  if (Result.isFailure(read)) return report(false, "versions", messageOf(read.failure));
  const wanted = read.success;

  report(true, "versions", office.tools.pinsVersions ? `${list(wanted)}, matching office.lock` : `office.yaml pins no versions, so the tool's defaults apply: ${list(wanted)}`);

  const applied = yield* plain(() => readApplied(office));
  const pending = applied === undefined ? [] : yield* plain(() => changes(office, applied.pins, wanted));

  if (pending.length > 0) {
    const described = yield* plain(() => pending.map((move) => describeMove(office, move)).join(", "));

    report("warn", "pending upgrade", `${described}; office up --upgrade applies it`);
  }
});

/** The repositories packages declare, each declaration that fails a failed check. */
export const accessChecks = Effect.fn("check.accessChecks")(function* (office: Office, report: Report) {
  return yield* anyFailure(plainPromise(() => declaredAccess(office))).pipe(Effect.match({
    onSuccess: ({ sources, problems }): DeclaredAccess[] => {
      for (const problem of problems) report(false, "package access", problem);

      return sources;
    },
    onFailure: (error): DeclaredAccess[] => {
      report(false, "package access", messageOf(error));

      return [];
    },
  }));
});

/**
 * The office's commit identity, and when office.yaml shares the host's gh login, whether it is
 * ready. An office without it isn't failed.
 */
export const gitChecks = Effect.fn("check.gitChecks")(function* (office: Office, report: Report, references: readonly Repository[], declared: readonly DeclaredAccess[]) {
  report(
    true,
    "git identity",
    office.git?.name === undefined
      ? "none in office.yaml: upgrade-tools commits as office cron, other commits use git's own config"
      : `${office.git.name} <${office.git.email}>, the default for the office's cron jobs (a host server's agents use the host's own git config)`,
  );

  const hook = hookNote(yield* plain(() => hookState(office)));

  report(hook.warn ? "warn" : true, "pre-commit hook", hook.detail);

  if (office.git?.credentials !== "gh") {
    report(true, "GitHub", "office.yaml doesn't use the host's gh login; only sources that read without a login clone, and agents can't push over HTTPS (add credentials: gh under git: to use it)");

    return;
  }

  const found = yield* Effect.result(plain(() => officeTool(office, "gh")));

  if (Result.isFailure(found)) return report(false, "GitHub", found.failure.message);
  const gh = found.success;

  if (gh === undefined) {
    report(false, "GitHub", "office.yaml shares the host's gh login, but gh isn't installed on this host (office setup --install-deps)");

    return;
  }

  const hosts = yield* githubHosts(office, references, declared);

  for (const host of hosts) {
    const login = yield* ghLogin(gh, host);
    const problem = login?.state !== "success" ? `${loginProblem(login)} (office setup guides the login; gh auth status --hostname ${host} shows more)` : undefined;

    report(problem === undefined, `GitHub ${host}`, problem ?? `logged in as ${login?.account ?? "?"} with gh ${gh.version}`);

    const helper = yield* gitHelper(host);
    const usesGh = yield* isGhHelper(helper);

    report(usesGh, `GitHub ${host}: host git`, usesGh ? `uses ${helper}` : `doesn't use gh (${helper ?? "no helper"}): run gh auth setup-git --hostname ${host}`);
  }
});

/** The skills in the office root's project skill folders, by ID, each labelled with its path; links included. */
const officeSkills = Effect.fnUntraced(function* (office: Office) {
  const fs = yield* FileSystem.FileSystem;
  const exists = (path: string) => fs.exists(path).pipe(Effect.orElseSucceed(() => false));
  const found = new Map<string, string>();

  for (const folder of [".agents/skills", ".opencode/skills"]) {
    const dir = join(office.dir, folder);

    if (!(yield* exists(dir))) continue;

    for (const id of (yield* fs.readDirectory(dir).pipe(Effect.mapError(error => new OfficeError({ message: error.message })))).sort()) {
      if (!found.has(id) && (yield* exists(join(dir, id, "SKILL.md")))) found.set(id, `the office's skill ${folder}/${id}`);
    }
  }

  return found;
});

/**
 * What sessions load from outside the office, for information: never a failure. Skills and plugins
 * come from the server's answer when there is one, the rest from reading the session's home. The
 * one warning is an outside skill or plugin with the name of one the office provides.
 */
export const outsideSection = Effect.fn("check.outsideSection")(function* (office: Office, report: Report, root: RootAnswer | undefined, info: (line: string) => void, { loaded: installed, applied }: Context) {
  const places = yield* plain(() => sessionPlaces(office));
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

  const scanned = yield* plain(() => scanOutside(places));
  const items = loaded === undefined ? scanned : yield* plain(() => withLoaded(scanned, loaded, office.dir));
  const lines = describeOutside(items, places.home);
  const source = loaded === undefined ? "read from the folders" : "skills and plugins as the server reports loading them, the rest read from the folders";

  if (lines.length === 0) info(`info outside the office: nothing in ${places.label} or above the office that sessions here load`);
  else info(`info outside the office: sessions here also load these from ${places.label} or above the office (${source}); listed for information`);

  for (const line of lines) info(`     - ${line}`);

  const provided: Provided = {
    skills: yield* officeSkills(office),
    plugins: new Map([...installed.plugins.keys()].map((name) => [name, `package ${name}'s plugin`])),
  };

  for (const warning of shadowing(items, provided, places.home, office.dir, loaded)) report("warn", "outside the office", warning);

  // What the office package's skill-folder settings hide from sessions, and what it can't: as
  // sync last applied them, which is what its plugin reads, with the plugin's default before then.
  const officePackage = installed.installed.find((item) => item.entry.name === "office");
  const ignored = officePackage === undefined ? [] : ignoredFolders(applied.ok ? applied.packages.get("office") : undefined);

  if (ignored.length === 0) return;

  const hidden = yield* plain(() => ignoredSkills(office.dir, ignored, places.home));

  for (const line of describeIgnoredSkills(hidden, places.home)) report(true, "ignored skill folders", line);
});
