import { join } from "node:path";
import { Effect, FileSystem, Result } from "effect";

import { Settings as OpenCode } from "../packages/opencode/settings.ts";
import { Settings as Secrets } from "../packages/secrets/declared.ts";
import { Settings as Tools } from "../packages/tools/settings.ts";
import { loadSelection } from "../sdk/selection.ts";
import type { SelectedOffice } from "../sdk/selection.ts";
import { gatherCandidate } from "./gather.ts";
import { sameEffect, typedInventory } from "./loader/definitions/inventory.ts";
import { loadOffice, OfficeError } from "./office.ts";
import { decode } from "./parse.ts";
import { verifyInstallation } from "./project/receipt.ts";
import type { Installation } from "./project/receipt.ts";
import { OfficeConfig } from "./schema.ts";

const host = new Map([
  ["tools", "runtime and tool policy"],
  ["mise-integration", "machine projection"],
  ["opencode", "plugin and server configuration"],
  ["office", "CLI tool floors and guidance"],
  ["secrets", "Executor bootstrap"],
]);
export const hostRequirements = [...host.keys()];

function missingEdges({ packages }: SelectedOffice) {
  const selected = new Set(packages.map(item => item.id));
  const problems: Array<string> = [];
  function require(owner: string, id: string) {
    if (selected.has(id)) {
      return;
    }
    const call = id === "office" ? "Workspace" : id === "opencode" ? "OpenCode" : id.split("-").map(part => part.charAt(0).toUpperCase() + part.slice(1)).join("");
    problems.push(`${owner} requires ${id}; yield* ${call}()${host.has(id) || id === "cron" ? " or use Standard()" : ""}`);
  }
  for (const [id, reason] of host) {
    require(`host: ${reason}`, id);
  }
  for (const { id, metadata, definition } of packages) {
    const requires = new Set(metadata.requires);
    if (definition.secrets && Object.keys(definition.secrets).length) {
      requires.add("secrets");
    }
    for (const dependency of requires) {
      require(id, dependency);
    }
  }
  if (problems.length) {
    return new OfficeError({ message: [
      `selected: ${[...selected].join(", ") || "(none)"}`,
      `host supplied by this distribution: ${hostRequirements.join(", ")}`,
      ...problems,
    ].join("\n") });
  }
}

function configOf(selection: SelectedOffice, hours: number) {
  const settings = new Map(selection.packages.map(item => [item.id, item.settings]));
  return Result.gen(function* () {
    const tools = yield* decode(Tools, settings.get("tools"));
    const opencode = yield* decode(OpenCode, settings.get("opencode"));
    const { entries: _, ...secrets } = yield* decode(Secrets, settings.get("secrets"));
    for (const id of Object.keys(tools.ages)) {
      if (!settings.has(id)) {
        return yield* Result.fail([`tools.ages.${id}: package not selected`]);
      }
    }
    function runtime(value: typeof tools.mise | typeof tools.sfw | typeof tools.executor) {
      const { pin, track: _, ...rest } = value;
      return pin === undefined ? rest : { ...rest, version: pin };
    }
    const config = {
      ...selection.identity, minimum_release_age: `${hours}h`,
      tools: { mise: runtime(tools.mise), sfw: runtime(tools.sfw), executor: runtime(tools.executor) },
      plugins: opencode.plugins, secrets,
      packages: selection.packages.map(({ id, input }) => {
        const entry = { name: id, settings: input };
        return Object.hasOwn(tools.ages, id) ? { ...entry, minimum_release_age: tools.ages[id] } : entry;
      }),
    };
    return yield* decode(OfficeConfig, opencode.server ? { ...config, opencode: opencode.server } : config);
  });
}

type Project = Pick<Installation, "root" | "minimumReleaseAgeHours"> & {
  collections: ReadonlyArray<Pick<Installation["collections"][number], "name" | "folder" | "commit">>;
};

const declarations = Effect.fnUntraced(function* ({ root, collections, minimumReleaseAgeHours }: Project) {
  const path = join(root, "office.ts");
  const fs = yield* FileSystem.FileSystem;
  if ((yield* fs.realPath(path)) !== path) {
    return yield* new OfficeError({ message: `${path}: expected an office entry without links` });
  }
  yield* sameEffect(path);
  const selection = yield* Effect.tryPromise({
    try: () => loadSelection(() => import(path), root),
    catch: error => new OfficeError({ message: `${path}: ${error instanceof Error ? error.message : String(error)}` }),
  });
  const missing = missingEdges(selection);
  if (missing) {
    return yield* missing;
  }
  const config = configOf(selection, minimumReleaseAgeHours);
  if (Result.isFailure(config)) {
    return yield* new OfficeError({ message: `office.ts: ${config.failure.join("; ")}` });
  }
  const office = yield* loadOffice(root, config.success);
  return { office, selection, ...yield* typedInventory(office, selection.packages, collections) };
}, Effect.catchTag("PlatformError", error => Effect.fail(new OfficeError({ message: error.message }))));

/** Runtime resolution precedes the registry it pins. Never expose a partial gathering as Desired. */
export const runtimePolicyOffice = Effect.fn("typed.runtimePolicyOffice")(function* (dir: string, verified?: Installation) {
  return (yield* declarations(yield* installationFor(dir, verified))).office;
});

export const gatherProject = Effect.fn("typed.gatherProject")(function* (project: Project, setup?: { installDeps: boolean }) {
  const { office, selection, inventory, origins, access } = yield* declarations(project);
  const gather = yield* gatherCandidate(office, inventory, setup);
  return { office, gather, selection, origins, access };
});

function installationFor(dir: string, verified?: Installation) {
  return verified?.root === dir ? Effect.succeed(verified) : verifyInstallation(dir);
}

export const evaluateProject = Effect.fn("typed.evaluateProject")(function* (dir: string, setup?: { installDeps: boolean }, verified?: Installation) {
  const installation = yield* installationFor(dir, verified);
  return { ...yield* gatherProject(installation, setup), installation };
});
