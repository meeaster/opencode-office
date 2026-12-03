import { Effect, Result, Schema } from "effect";
import { PackageError } from "../../../sdk/index.ts";
import type { SettingValue, SetupContext } from "../../../sdk/index.ts";
import { definitionRoot, packageDeliveryDir } from "../../bound-paths.ts";
import type { Office } from "../../office.ts";
import type { PackageManifest } from "../sources/manifest-schema.ts";
import type { RegistryHandle } from "../sources/manifest-schema.ts";
import { loadIntegrations, selectedIntegrations } from "./integrations.ts";
import type { Integration } from "./integrations.ts";
import type { InstalledPackages } from "./inventory.ts";


export type Registered = {
  /** The registries this package provides, by ID. */
  registries: Map<string, RegistryHandle>;
  /** What it added to any registry, not yet validated. */
  additions: Array<{ id: string; value: unknown }>;
};

type SetUp = { name: string; namespace: string; settings: Record<string, SettingValue>; folder: string; root: string; registered: Registered };

/** With any invalid settings or a blocked inventory, no setup runs. A package whose setup fails is `onProblem`'s, with what it failed with, and isn't set up. */
export const registerPackages = Effect.fn("registration.registerPackages")(function* (office: Pick<Office, "dir">, inventory: InstalledPackages, onProblem: (name: string, cause: unknown) => void) {
  if (inventory.blocked || inventory.invalidSettings.length) {
    return [];
  }

  const setUp: Array<SetUp> = [];

  for (const item of inventory.installed) {
    const name = item.entry.name;
    const folder = definitionRoot(office.dir, item);

    const registered = yield* Effect.gen(function* () {
      const integrations = yield* Effect.try({ try: () => selectedIntegrations(item.integrations, inventory), catch: error => error }).pipe(Effect.flatMap(active => loadIntegrations(name, folder, active)));

      return yield* registerPackage({ name, manifest: item.manifest, settings: item.settings, integrations, selected: inventory.selected });
    }).pipe(Effect.result);

    if (Result.isSuccess(registered)) {
      setUp.push({ name, namespace: item.manifest.namespace, settings: item.settings, folder, root: packageDeliveryDir(office.dir, item), registered: registered.success });
    } else {
      yield* Effect.sync(() => onProblem(name, registered.failure));
    }
  }

  return setUp;
});

type SetupInput = {
  name: string;
  manifest: PackageManifest;
  /** The validated settings with defaults applied, as `ctx.settings`. */
  settings: Record<string, SettingValue>;
  /** Its integrations whose provider is selected, whose setups run after its own, adding as this package. */
  integrations: ReadonlyArray<Integration>;
  /** The packages the office selects, the required built-ins included, for `ctx.providers.selected`. */
  selected: ReadonlySet<string>;
};

/**
 * Runs `setup`, then each given integration's, and gathers their registrations. Fails when a setup
 * or a registration call fails, with what it failed with.
 */
const registerPackage = Effect.fnUntraced(function* ({ name, manifest, settings, integrations, selected }: SetupInput) {
  const registries = new Map<string, RegistryHandle>();
  const additions: Registered["additions"] = [];

  function isSelected(provider: string, method: "selected" | "require"): boolean {
    if (typeof provider !== "string" || provider.startsWith("@")) {
      throw new Error(`providers.${method}: name a package as office.yaml does, such as executor, not ${JSON.stringify(provider)}`);
    }

    return selected.has(provider);
  }

  const ctx: SetupContext = {
    settings: structuredClone(settings),
    registry: (handle: RegistryHandle) => Effect.suspend(() => {
      const { id } = handle;

      if ((id !== name && !(id.startsWith(`${name}.`) && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id.slice(name.length + 1)))) || registries.has(id)) {
        return Effect.fail(new PackageError({ message: `invalid or duplicate registry ${id}` }));
      }

      // Gathering decodes the registry's entries with its schema.
      if (!Schema.isSchema(handle.schema)) {
        return Effect.fail(new PackageError({ message: `registry ${id}: its schema must be a Schema from effect` }));
      }
      registries.set(id, handle);

      return Effect.void;
    }),
    add: (handle, value) => Effect.sync(() => {
      additions.push({ id: handle.id, value });
    }),
    providers: {
      selected: provider => isSelected(provider, "selected"),
      require: (provider, what) => Effect.suspend(() => isSelected(provider, "require") ? Effect.void : Effect.fail(new PackageError({ message: `${what} needs package ${provider}, which office.yaml doesn't select; add ${provider} to office.yaml, or turn it off` }))),
    },
  };

  if (manifest.setup) {
    yield* manifest.setup(ctx);
  }

  for (const integration of integrations) {
    yield* integration.setup({ settings: structuredClone(settings), add: (handle, value) => ctx.add(handle, value) });
  }

  return { registries, additions } satisfies Registered;
});
