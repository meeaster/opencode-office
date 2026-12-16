import { Effect, Predicate } from "effect";
import { PackageError } from "../../sdk/index.ts";
import type { AppliedCapability, AppliedCommand, AppliedInputs, PackageServices, Run } from "../../sdk/index.ts";
import { runningUnit } from "../features/systemd/units.ts";
import { UserSystemd } from "../features/systemd/user-systemd.ts";
import { verifiedAppliedSfw } from "../features/tools/firewall.ts";
import type { Gathered } from "../gather.ts";
import { hostMachine, officeInfo } from "../lifecycle-inputs.ts";
import { machineData } from "../office.ts";
import type { Office } from "../office.ts";

/**
 * Runs the capability with `capability`'s id as the selected package that lists it in its
 * definition's `applied`: that package's own `run`, never the one the caller passed, with that
 * package's inputs and `caller`, the package whose command office dispatched.
 */
const useCapability = Effect.fnUntraced(function* (office: Office, packages: Pick<Gathered, "packages" | "entries">, caller: string, capability: unknown, arg: unknown) {
  const id = Predicate.hasProperty(capability, "id") && typeof capability.id === "string" ? capability.id : undefined;

  if (id === undefined) {
    return yield* new PackageError({ message: "applied.use takes a capability from Applied.define" });
  }
  const provider = packages.packages.find(item => item.manifest.applied.some(listed => listed.id === id));
  const listed = provider?.manifest.applied.find(item => item.id === id);

  if (provider === undefined || listed === undefined) {
    return yield* new PackageError({ message: `no selected package provides applied capability ${id}; select its package and run office sync` });
  }
  const inputs: AppliedInputs = {
    office: officeInfo(office), entries: packages.entries, settings: structuredClone(provider.settings),
    machineData: machineData(office, provider.entry.name), machine: yield* hostMachine(office), caller,
  };

  return yield* listed.run(inputs, arg).pipe(Effect.mapError(error => new PackageError({ message: error.message })));
});

/** `applied.use` for the command of package `caller`, run with the services and environment of the caller that built it. */
export const appliedCapabilities = Effect.fn("commands.appliedCapabilities")(function* (office: Office, packages: Pick<Gathered, "packages" | "entries">) {
  const services = yield* Effect.context<PackageServices>();

  return (caller: string): AppliedCommand["use"] => <Arg, Out>(capability: AppliedCapability<Arg, Out>, arg: Arg) => {
    // The provider's own run is the one office calls; its result is what the provider's handle declares.
    const used = useCapability(office, packages, caller, capability, arg).pipe(Effect.provide(services)) as Run<Out>;

    return used;
  };
});

export const appliedCommands = Effect.fn("commands.appliedCommands")(function* (office: Office, packages: Gathered) {
  const manager = yield* UserSystemd;
  const use = yield* appliedCapabilities(office, packages);

  return (owner: string): AppliedCommand => ({
    runningUnit: id => runningUnit(office, packages, owner, id).pipe(Effect.provideService(UserSystemd, manager)),
    installedSfw: () => verifiedAppliedSfw(office),
    use: use(owner),
  });
});
