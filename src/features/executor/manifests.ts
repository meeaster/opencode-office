import { Effect, Schema } from "effect";
import { executor } from "../../../packages/executor/handles.ts";
import { appFolders, readManifest } from "../../../packages/executor/inventory.ts";
import { settingsSchema as executorSettings } from "../../../packages/executor/settings.ts";
import type { Gathered } from "../../gather.ts";
import type { Office } from "../../office.ts";

export const checkAppManifests = Effect.fn("executor.checkAppManifests")(function* (office: Office, gather: Gathered) {
  const apps = gather.packages.find(pkg => pkg.entry.name === "executor");
  if (apps) {
    const settings = yield* Schema.decodeUnknownEffect(executorSettings)(apps.settings);
    const folders = yield* appFolders(office.dir, settings.catalog_apps, gather.entries(executor.apps));
    for (const app of folders) {
      yield* readManifest(app.dir);
    }
  }
});
