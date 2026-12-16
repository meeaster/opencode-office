import { Console, Effect, FileSystem } from "effect";
import { removeFile } from "../../features/machine/owned-files.ts";
import { machineFolders } from "../../features/machine/paths.ts";
import { holdingRecord, readMachine, writeMachine } from "../../features/machine/record.ts";
import type { MachineFile } from "../../features/machine/record.ts";
import { removeEmptyFirewallFolders } from "../../features/tools/firewall.ts";
import { changeText } from "../../lib/change.ts";
import { pendingOwners } from "../../loader/lifecycle/shutdown.ts";
import { filesystemError, problem } from "../../launcher/records.ts";

/**
 * `office sync --release-machine`: removes every file the office wrote on this machine, and its
 * consent. Refuses before touching any while a package's down hook is still pending, since only it
 * can stop what that package installed.
 */
export const release = Effect.fn("launcher.release")(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const folders = yield* machineFolders;
  // First, with or without a claim: an office without one can still have started what only a down hook stops.
  const owners = yield* pendingOwners(dir).pipe(Effect.mapError(error => problem(`Cannot release machine: ${error.message}`)));
  if (owners.length) {
    return yield* problem(`Cannot release machine while packages ${owners.join(", ")} have pending down hooks; run office down first`);
  }
  const record = yield* readMachine();
  if (!record) {
    yield* Console.log("No machine claim to release");
    return;
  }
  if (record.office.dir !== dir) {
    return yield* problem(`This machine belongs to ${record.office.dir}; refusing release from ${dir}`);
  }
  const keep: Array<MachineFile> = [];
  for (const file of record.files) {
    const result = yield* removeFile(file, "as office sync --release-machine asked");
    if (result.line) {
      yield* Console.log(changeText(result.line));
    }
    if (!result.removed) {
      keep.push(file);
    }
  }
  yield* removeEmptyFirewallFolders();
  if (keep.length) {
    yield* writeMachine({ ...record, files: keep });
    return yield* problem(`Unresolved machine files remain in ${folders.machineRecord}; retry office sync --release-machine`);
  }
  yield* fs.remove(folders.machineRecord);
  yield* Console.log(`office ${record.office.name} no longer manages this machine`);
}, holdingRecord, Effect.catchTag("PlatformError", filesystemError));
