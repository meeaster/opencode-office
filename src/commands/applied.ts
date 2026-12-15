import { Effect } from "effect";
import type { AppliedCommand } from "../../sdk/index.ts";
import { runningUnit } from "../features/systemd/units.ts";
import type { UnitInputs } from "../features/systemd/units.ts";
import { UserSystemd } from "../features/systemd/user-systemd.ts";
import { verifiedAppliedSfw } from "../features/tools/firewall.ts";
import type { Office } from "../office.ts";

export const appliedCommands = Effect.fn("commands.appliedCommands")(function* (office: Office, packages: UnitInputs) {
  const manager = yield* UserSystemd;
  return (owner: string): AppliedCommand => ({
    runningUnit: id => runningUnit(office, packages, owner, id).pipe(Effect.provideService(UserSystemd, manager)),
    installedSfw: () => verifiedAppliedSfw(office),
  });
});
