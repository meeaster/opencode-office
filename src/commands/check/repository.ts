import { Effect, FileSystem, Result, Schema } from "effect";
import { join } from "node:path";

import { describeIgnoredSkills, ignoredFolders, ignoredSkills } from "../../../packages/office/plugin/ignored-skills.ts";
import { hookNote, hookState } from "../../features/machine/hook.ts";
import { changes, describeMove, readApplied, toolsFor, wantedPins } from "../../features/tools/runtime-pins.ts";
import { claudeNote, describeOutside, scanOutside, sessionPlaces, shadowing, withLoaded } from "../../features/opencode/outside.ts";
import type { Loaded, Provided } from "../../features/opencode/outside.ts";
import { ghLogin, githubHosts, gitHelper, isGhHelper, loginProblem } from "../../github.ts";
import { declaredAccess } from "../../loader/access.ts";
import type { DeclaredAccess } from "../../loader/access.ts";
import { resolvePackages } from "../../loader/sources/selection.ts";
import { OfficeError } from "../../office.ts";
import type { Office } from "../../office.ts";
import { issueLines } from "../../parse.ts";
import { effectVersion } from "../../tool.ts";
import type { defaultPins } from "../../versions.ts";
import { anyFailure, messageOf } from "./context.ts";
import type { Context, Report, RootAnswer } from "./context.ts";
import type { OfficeToolLookup } from "./host.ts";

/** The versions office.yaml pins, whether office.lock matches, and what is pending. */
export const versionChecks = Effect.fn("check.versionChecks")(function* (office: Office, report: Report) {
  const tools = toolsFor(office);
  const list = (pins: typeof defaultPins) => tools.map((tool) => `${tool} ${pins[tool].version}`).join(", ");
  const read = yield* Effect.result(anyFailure(wantedPins(office)));

  if (Result.isFailure(read)) {
    return yield* report(false, "versions", messageOf(read.failure));
  }
  const wanted = read.success;

  yield* report(true, "versions", office.tools.pinsVersions ? `${list(wanted)}, matching office.lock` : `office.yaml pins no versions, so the tool's defaults apply: ${list(wanted)}`);

  const applied = yield* readApplied(office);
  const pending = applied === undefined ? [] : changes(office, applied.pins, wanted);

  if (pending.length > 0) {
    const described = (yield* Effect.forEach(pending, (move) => describeMove(office, move))).join(", ");

    yield* report("warn", "pending upgrade", `${described}; office up --upgrade applies it`);
  }
});

const EffectManifest = Schema.fromJsonString(Schema.Struct({ version: Schema.String }));

/**
 * Whether the `effect` installed at the office's root, which `tsc`, the editor and the office's
 * scripts use, is the executable's. A difference is a warning: definitions always get the
 * executable's copy. No copy is a warning only when the office writes packages of its own.
 */
export const effectCheck = Effect.fn("check.effectCheck")(function* (office: Office, report: Report) {
  const fs = yield* FileSystem.FileSystem;
  const file = join(office.dir, "node_modules/effect/package.json");
  const fix = `pnpm add --save-dev --save-exact effect@${effectVersion}`;

  if (!(yield* fs.exists(file).pipe(Effect.orElseSucceed(() => false)))) {
    const { packages } = yield* resolvePackages(office, undefined, true).pipe(Effect.orElseSucceed(() => ({ packages: [] })));
    const own = yield* Effect.filter(packages, item => item.kind === "local" ? fs.exists(join(item.dir, "office.ts")).pipe(Effect.orElseSucceed(() => false)) : Effect.succeed(false));

    if (own.length > 0) {
      yield* report("warn", "effect", `not installed at the office's root, which tsc and the editor need for the office's own packages; ${fix} installs the executable's ${effectVersion}`);
    }

    return;
  }

  const read = yield* Effect.result(fs.readFileString(file).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(EffectManifest)),
    Effect.catchTag("SchemaError", error => Effect.fail(issueLines(error.issue).join("; "))),
    Effect.catchTag("PlatformError", error => Effect.fail(error.message)),
  ));

  if (Result.isFailure(read)) {
    return yield* report("warn", "effect", `can't read node_modules/effect/package.json (${read.failure}); ${fix} installs the executable's ${effectVersion}`);
  }
  const installed = read.success.version;

  if (installed === effectVersion) {
    yield* report(true, "effect", `${installed} at the office's root, the executable's`);
  } else {
    yield* report("warn", "effect", `the office's root has ${installed} and the executable carries ${effectVersion}; ${fix} installs the executable's`);
  }
});

/** The repositories packages declare, each declaration that fails a failed check. */
export const accessChecks = Effect.fn("check.accessChecks")(function* (office: Office, report: Report) {
  return yield* anyFailure(declaredAccess(office)).pipe(Effect.matchEffect({
    onSuccess: ({ sources, problems }) => Effect.as(Effect.forEach(problems, problem => report(false, "package access", problem), { discard: true }), sources),
    onFailure: (error): Effect.Effect<Array<DeclaredAccess>> => Effect.as(report(false, "package access", messageOf(error)), []),
  }));
});

/**
 * The office's commit identity, and when office.yaml shares the host's gh login, whether it is
 * ready. An office without it isn't failed.
 */
export const gitChecks = Effect.fn("check.gitChecks")(function* (office: Office, report: Report, declared: ReadonlyArray<DeclaredAccess>, lookup: OfficeToolLookup) {
  yield* report(
    true,
    "git identity",
    office.git?.name === undefined
      ? "none in office.yaml: upgrade-tools commits as office cron, other commits use git's own config"
      : `${office.git.name} <${office.git.email}>, the default for the office's cron jobs (a host server's agents use the host's own git config)`,
  );

  const hook = hookNote(yield* hookState(office));

  yield* report(hook.warn ? "warn" : true, "pre-commit hook", hook.detail);

  if (office.git?.credentials !== "gh") {
    yield* report(true, "GitHub", "office.yaml doesn't use the host's gh login; only sources that read without a login clone, and agents can't push over HTTPS (add credentials: gh under git: to use it)");

    return;
  }

  const found = yield* lookup("gh");

  if (Result.isFailure(found)) {
    return yield* report(false, "GitHub", found.failure.message);
  }
  const gh = found.success;

  if (gh === undefined) {
    yield* report(false, "GitHub", "office.yaml shares the host's gh login, but gh isn't installed on this host (office setup --install-deps)");

    return;
  }

  const hosts = yield* githubHosts(office, declared);

  for (const host of hosts) {
    const login = yield* ghLogin(gh, host);
    const problem = login?.state !== "success" ? `${loginProblem(login)} (office setup guides the login; gh auth status --hostname ${host} shows more)` : undefined;

    yield* report(problem === undefined, `GitHub ${host}`, problem ?? `logged in as ${login?.account ?? "?"} with gh ${gh.version}`);

    const helper = yield* gitHelper(host);
    const usesGh = yield* isGhHelper(helper);

    yield* report(usesGh, `GitHub ${host}: host git`, usesGh ? `uses ${helper}` : `doesn't use gh (${helper ?? "no helper"}): run gh auth setup-git --hostname ${host}`);
  }
});

/** The skills in the office root's project skill folders, by ID, each labelled with its path; links included. */
const officeSkills = Effect.fnUntraced(function* (office: Office) {
  const fs = yield* FileSystem.FileSystem;
  const exists = (path: string) => fs.exists(path).pipe(Effect.orElseSucceed(() => false));
  const found = new Map<string, string>();

  for (const folder of [".agents/skills", ".opencode/skills"]) {
    const dir = join(office.dir, folder);

    if (!(yield* exists(dir))) {
      continue;
    }

    for (const id of (yield* fs.readDirectory(dir).pipe(Effect.mapError(error => new OfficeError({ message: error.message })))).sort()) {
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
export const outsideSection = Effect.fn("check.outsideSection")(function* (office: Office, report: Report, root: RootAnswer | undefined, info: (line: string) => Effect.Effect<void>, { loaded: installed, applied }: Context) {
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

  const claude = yield* claudeNote(office.packages);

  if (claude !== undefined) {
    yield* info(`info outside the office: ${claude}`);
  }

  const provided: Provided = {
    skills: yield* officeSkills(office),
    plugins: new Map([...installed.plugins.keys()].map((name) => [name, `package ${name}'s plugin`])),
  };

  for (const warning of shadowing(items, provided, places.home, office.dir, loaded)) {
    yield* report("warn", "outside the office", warning);
  }

  // What the office package's skill-folder settings hide from sessions, and what it can't: as
  // sync last applied them, which is what its plugin reads, with the plugin's default before then.
  const officePackage = installed.installed.find((item) => item.entry.name === "office");
  const ignored = officePackage === undefined ? [] : ignoredFolders(applied.ok ? applied.packages.get("office") : undefined);

  if (ignored.length === 0) {
    return;
  }

  const hidden = yield* ignoredSkills(office.dir, ignored, places.home);

  for (const line of describeIgnoredSkills(hidden, places.home)) {
    yield* report(true, "ignored skill folders", line);
  }
});
