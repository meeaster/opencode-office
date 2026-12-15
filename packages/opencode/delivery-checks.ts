import { join } from "node:path";
import { Effect } from "effect";
import type { Lifecycle, Problem } from "@office/core/sdk";
import { opencode } from "./handles.ts";
import { configFile, installedPanelNames, locate, panelDir, panelId, panelState, readPanelRecord, removalNote } from "./panels.ts";
import { entries as pluginEntries, pluginFolder, readCopies } from "./ownership.ts";
import { bundleChecks } from "./bundles.ts";

export const deliveryChecks = Effect.fn("opencode.deliveryChecks")(function* ({ office, entries }: Lifecycle<unknown>) {
  const problems: Array<Problem> = [];
  const plugins = new Set(entries(opencode.plugins).map(row => row.owner));
  const copies = yield* readCopies(office);

  for (const name of copies) {
    if (!plugins.has(name)) {
      problems.push({ level: "failed", message: `${pluginFolder}/${name} is a delivered copy with no declared package plugin (office sync removes it)` });
    }
  }

  for (const { name, office: owned, target, copied } of yield* pluginEntries(office, copies)) {
    if (copied || !owned || target === undefined || plugins.has(name)) {
      continue;
    }
    problems.push({ level: "failed", message: `${pluginFolder}/${name} links to ${target}, the plugin of no declared package (office sync removes it)` });
  }

  const verify = yield* bundleChecks(office, copies);
  for (const name of plugins) {
    const problem = yield* verify(name);
    problems.push({ level: problem ? "failed" : "passed", message: problem ?? `plugin bundled to ${pluginFolder}/${name} (office-wide discovery)` });
  }
  const panels = entries(opencode.panels).map(row => ({ name: row.owner, bundle: join(row.folder, row.value.file) }));
  const report = (ok: boolean | "warn", name: string, detail: string) => {
    problems.push({ level: ok === "warn" ? "warning" : ok ? "passed" : "failed", message: `${name}: ${detail}` });
  };
  const where = yield* locate();

  if (where.kind === "unreachable") {
    for (const panel of panels) {
      report("warn", `panel ${panelId(panel.name)}`, `not checked: ${where.reason}`);
    }

    return problems;
  }

  const { machine } = where;
  const config = yield* configFile(machine);

  for (const panel of panels) {
    const state = yield* panelState(machine, panel);
    const notes: Array<string> = [];
    let ok: boolean | "warn" = true;

    if (state.record === undefined && !state.current) {
      ok = false;
      notes.push(`not installed on ${machine.label} (office sync installs it in ${panelDir(machine, panel.name)})`);
    } else if (state.current) {
      notes.push(`installed on ${machine.label} in ${panelDir(machine, panel.name)}, matching this office's bundle${state.record !== undefined && state.record.dir !== office.dir ? ` (last synced by office ${state.record.office})` : ""}`);
    } else {
      ok = "warn";
      notes.push(
        state.record !== undefined && state.record.dir !== office.dir
          ? `${machine.label} has another bundle, installed by office ${state.record.office} (${state.record.dir}); the last sync wins, so office sync here installs this office's`
          : `${machine.label} has another bundle than this office's; office sync installs this office's`,
      );
    }

    if (state.registered === undefined) {
      ok = false;
      notes.push(`${config} can't be read`);
    } else if (state.registered) {
      notes.push(`registered in ${config}`);
    } else {
      ok = false;
      notes.push(`not in plugins in ${config} (office sync adds ${machine.url(panel.name)})`);
    }

    report(ok, `panel ${panelId(panel.name)}`, notes.join("; "));
  }

  for (const name of yield* installedPanelNames(machine)) {
    const record = yield* readPanelRecord(machine, name);

    if (panels.some((panel) => panel.name === name) || record?.dir !== office.dir || record.office !== office.name) {
      continue;
    }

    const note = yield* removalNote(machine, name);

    report("warn", `panel ${panelId(name)}`, `this office installed it, but none of its packages has that panel now. ${note}`);
  }
  return problems;
});
