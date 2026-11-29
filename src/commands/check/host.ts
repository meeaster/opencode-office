import { Effect, FileSystem, Result, Schema } from "effect";
import * as Toml from "effect/encoding/Toml";
import { join } from "node:path";

import { envFilePath } from "../../features/machine/paths.ts";
import { sourceLine, sourcedBy } from "../../features/machine/host-env.ts";
import { officeCommands, officeTool, officeToolNamed, type OfficeTool, required } from "../../features/tools/host-tools.ts";
import { claim } from "../../features/machine/record.ts";
import { hostWrappers, wrappedCommands } from "../../features/tools/sfw.ts";
import { machineFile } from "../../features/mise-integration/delivery.ts";
import { toolPins } from "../../features/mise-integration/mise-toml.ts";
import { type Office, OfficeError } from "../../office.ts";
import { plain } from "../../lib/plain.ts";
import { decode, openDecodeOptions } from "../../parse.ts";
import type { Report } from "./context.ts";

/** The text of `path`, or undefined when it can't be read, such as when it is missing. */
const readIfAny = (path: string) => Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;

  return (yield* fs.exists(path)) ? yield* fs.readFileString(path) : undefined;
}).pipe(Effect.orElseSucceed(() => undefined));

/**
 * The tools the office CLI runs, the office package's: whether this host has the shared tools
 * office up applied, and which of them the office's own mise files pin too.
 */
export const officeToolChecks = Effect.fn("check.officeToolChecks")(function* (office: Office, report: Report) {
  const install = "office up installs it (office setup --install-deps, until then)";
  const found: string[] = [];

  for (const command of officeCommands) {
    const read = yield* Effect.result(plain(() => officeTool(office, command)));

    if (Result.isFailure(read)) {
      report(false, `office tool ${command}`, read.failure.message);

      continue;
    }

    const tool: OfficeTool | undefined = read.success;

    if (tool?.managed === true) {
      found.push(`${command} ${tool.version}`);

      continue;
    }

    const pin = `office up hasn't applied the office package's ${command} on this machine`;
    const detail = tool === undefined ? `${pin}, and there is no other copy; ${install}` : `${pin}, so office runs ${command} ${tool.version} from ${tool.path}; ${install}`;

    report(tool === undefined && required.includes(command) ? false : "warn", `office tool ${command}`, detail);
  }

  if (found.length > 0) report(true, "office tools", `${found.join(", ")}: the versions office up applied`);

  const fs = yield* FileSystem.FileSystem;
  const files = ["mise.toml", machineFile];
  const duplicates: string[] = [];

  for (const file of files) {
    const path = join(office.dir, file);
    const text = (yield* fs.exists(path).pipe(Effect.orElseSucceed(() => false))) ? yield* fs.readFileString(path).pipe(Effect.mapError(error => new OfficeError({ message: error.message }))) : undefined;
    const pins = text === undefined ? [] : toolPins(text).filter((pin) => officeToolNamed(pin.tool) !== undefined);

    if (pins.length > 0) duplicates.push(`${file} pins ${pins.map((pin) => `${pin.tool} ${pin.version}`).join(" and ")}`);
  }

  if (duplicates.length > 0) {
    report("warn", "office tools", `${duplicates.join("; ")}, which the office package now requires as shared tools: machine.toml's exact pin holds office bump's selection, and mise.toml's applies only in the office folder, where agents can run another version than the office CLI does; you can remove these pins unless one holds a tool back on purpose`);
  }
});

/** An age as hours when it is one office.yaml can hold (36h, 3d, 2w), else undefined. */
function hours(age: string): number | undefined {
  const match = /^(\d+)([hdw])$/.exec(age);

  return match === null ? undefined : Number(match[1]) * (match[2] === "h" ? 1 : match[2] === "d" ? 24 : 168);
}

const MiseSettings = Schema.Struct({ settings: Schema.Struct({ minimum_release_age: Schema.String }) });

/**
 * Notes on office.yaml's `tools`, none a failure: a `[settings] minimum_release_age` in the office's machine.toml or mise.toml
 * other than the office's, which MISE_MINIMUM_RELEASE_AGE in the office's environment overrides.
 */
export const toolsNotes = Effect.fn("check.toolsNotes")(function* (office: Office) {
  const { tools } = office;
  const notes: string[] = [];

  for (const name of ["machine.toml", "mise.toml"]) {
    const text = yield* readIfAny(join(office.dir, name));

    if (text === undefined) continue;
    const parsed = Toml.parse(text);

    if (Result.isFailure(parsed)) continue;
    const read = decode(MiseSettings, parsed.success, openDecodeOptions);
    const setting = read.ok ? read.value.settings.minimum_release_age : undefined;

    if (setting === undefined || setting === tools.minimumReleaseAge) continue;

    const same = hours(setting);

    if (same !== undefined && same === hours(tools.minimumReleaseAge)) continue;

    notes.push(`${name} sets minimum_release_age = "${setting}" under [settings], but the office's environment sets MISE_MINIMUM_RELEASE_AGE=${tools.minimumReleaseAge} (minimum_release_age in office.yaml), which wins wherever it is loaded; remove the setting or change the office's age`);
  }

  return notes;
});

/** Whether Socket Firewall is on, and where it applies. */
export const firewallChecks = Effect.fn("check.firewallChecks")(function* (office: Office, report: Report) {
  const age = office.tools.minimumReleaseAge;
  const ages = hours(age) === 0 ? "package managers and mise take releases as soon as they're published (minimum_release_age: 0)" : `package managers and mise take only releases at least ${age} old`;

  if (!office.socketFirewall) {
    report("warn", "Socket Firewall", `off (enabled: false for sfw under tools in office.yaml): package downloads aren't checked; ${ages}`);

    return;
  }

  if ((yield* plain(() => claim(office))).kind !== "ours") {
    report("warn", "Socket Firewall", "on in office.yaml, but nothing is installed on this machine until the office may manage it (see the machine line), so package downloads here aren't checked");

    return;
  }

  const wrappers = yield* plain(() => hostWrappers());
  const envFile = yield* plain(() => envFilePath());

  report(true, "Socket Firewall", `on: ${wrappedCommands.join(", ")} and mise installs go through sfw, from ${wrappers} first on PATH in ${envFile} (each file is on its machine line below); ${ages}`);
});

/**
 * Whether the user's shell startup sources the environment file: a note, never a failure, since
 * office never edits those files and can't see every way a shell could source it.
 */
export const shellCheck = Effect.fn("check.shellCheck")(function* (report: Report) {
  const where = yield* plain(() => sourcedBy());

  if (where !== undefined) return report(true, "shell environment", `sourced from ${where}`);
  const envFile = yield* plain(() => envFilePath());
  const line = yield* plain(() => sourceLine());

  report("warn", "shell environment", `no shell startup file sources ${envFile} that office can see, so your terminal's package managers bypass Socket Firewall; add after mise activate in ~/.zshrc: ${line}`);
});
