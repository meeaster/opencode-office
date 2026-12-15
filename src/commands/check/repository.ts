import { Effect, Result } from "effect";

import { changes, describeMove, readApplied, wantedPins } from "../../features/tools/runtime-pins.ts";
import { credentialGh, ghLogin, githubHosts, gitHelper, isGhHelper, loginProblem } from "../../github.ts";
import type { DeclaredAccess } from "../../github.ts";
import { selectsPackage } from "../../office.ts";
import type { Office } from "../../office.ts";
import { pinnedTools } from "../../schema.ts";
import { anyFailure, messageOf } from "./context.ts";
import type { Report } from "./context.ts";
import type { OfficeToolLookup } from "./host.ts";

/** The versions the project pins, whether office.lock matches, and what is pending. */
export const versionChecks = Effect.fn("check.versionChecks")(function* (office: Office, report: Report) {
  const read = yield* Effect.result(anyFailure(wantedPins(office)));

  if (Result.isFailure(read)) {
    return yield* report(false, "versions", messageOf(read.failure));
  }
  const wanted = read.success;

  const list = pinnedTools.map(tool => {
    const runtime = office.tools.runtimes[tool];
    const policy = runtime.version === undefined ? `track release, ${runtime.minimumReleaseAge}` : "pinned";
    return `${tool} ${wanted[tool].version} (${policy})`;
  });

  yield* report(true, "versions", `${list.join(", ")}, matching office.lock`);

  const applied = yield* readApplied(office);
  const pending = applied === undefined ? [] : changes(office, applied.pins, wanted);

  if (pending.length > 0) {
    const described = pending.map(describeMove).join(", ");

    yield* report("warn", "pending upgrade", `${described}; office up --upgrade applies it`);
  }
});

/**
 * The office's commit identity, and when the project shares the host's gh login, whether it is
 * ready. An office without it isn't failed.
 */
export const gitChecks = Effect.fn("check.gitChecks")(function* (office: Office, report: Report, declared: ReadonlyArray<DeclaredAccess>, lookup: OfficeToolLookup) {
  yield* report(
    true,
    "git identity",
    office.git?.name === undefined
      ? "none in the project: upgrade-tools commits as office cron, other commits use git's own config"
      : `${office.git.name} <${office.git.email}>, the default for the office's cron jobs (a host server's agents use the host's own git config)`,
  );

  if (office.git?.credentials !== "gh") {
    yield* report(true, "GitHub", "the project doesn't use the host's gh login; only sources that read without a login clone, and agents can't push over HTTPS (set git.credentials to 'gh' to use it)");

    return;
  }

  const found = Result.flatMap(yield* lookup("gh"), gh => credentialGh(gh, selectsPackage(office, "office")));

  if (Result.isFailure(found)) {
    return yield* report(false, "GitHub", found.failure.message);
  }
  const gh = found.success;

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
