import { join } from "node:path";
import { watchAppliedSettingsAs } from "@office/sdk/applied-settings";
import type { Plugin } from "@opencode/plugin/effect";
import { Agent, Model } from "@opencode/plugin/effect";
import { Cause, Effect, Result, Stream } from "effect";
import type { Maintenance } from "../settings.ts";
import { Settings } from "../settings.ts";

const packageName = "knowledge";
const automationName = "Daily knowledge maintenance";
const coordinatorInstruction = "You are the daily knowledge maintenance coordinator.";
const title = "Knowledge maintenance";

export interface MaintenanceHost {
  readonly location: Pick<Plugin.Context["location"], "directory" | "workspaceID">;
  readonly experimental: Pick<Plugin.Context["experimental"], "automation">;
  readonly session: Pick<Plugin.Context["session"], "list" | "create" | "switchModel">;
}

export const startMaintenance = (ctx: MaintenanceHost, root: string) =>
  Effect.gen(function* () {
    const { directory, workspaceID } = ctx.location;
    if (directory !== root || workspaceID !== undefined) {
      return;
    }

    const automation = ctx.experimental?.automation;
    if (!automation) {
      yield* Effect.logWarning("knowledge_maintenance.automation_api_unavailable");
      return;
    }

    const folder = join(root, ".office/packages/knowledge/maintenance");
    const prompt = [
      coordinatorInstruction,
      `Read ${JSON.stringify(join(folder, "RUN.md"))} and follow its instructions for this run.`,
      "Perform the checkpoint through the scanner as described there.",
    ].join("\n");

    const reconcile = Effect.fn("KnowledgeMaintenance.reconcile")(function* (settings: Maintenance | undefined) {
      const listed = yield* automation.list({ directory });
      if (!settings?.enabled && !listed.some(item => item.name === automationName)) {
        return;
      }
      let page = yield* ctx.session.list({ directory, parentID: null, order: "asc" });
      const coordinators: Array<(typeof page.data)[number]> = [];
      for (;;) {
        coordinators.push(...page.data.filter(session =>
          session.metadata?.knowledgeMaintenance === true && session.location.workspaceID === undefined
        ));
        if (page.cursor.next === undefined) {
          break;
        }
        page = yield* ctx.session.list({ cursor: page.cursor.next });
      }

      const coordinatorIDs = new Set(coordinators.map(session => session.id));
      const owned = listed.filter(item =>
        item.name === automationName && item.directory === root &&
        item.sessionID !== undefined && coordinatorIDs.has(item.sessionID) &&
        item.action.type === "prompt" && item.action.to.session === item.sessionID &&
        item.action.prompt.startsWith(`${coordinatorInstruction}\n`)
      );
      if (!settings?.enabled) {
        for (const item of owned) {
          yield* automation.delete({ automationID: item.id });
        }
        return;
      }

      if (!settings.models) {
        return yield* Effect.fail(new Error("Enabled knowledge maintenance requires role models"));
      }
      const model = Model.Ref.parse(settings.models.coordinator);
      const parent = coordinators[0] ?? (yield* ctx.session.create({
        title,
        agent: Agent.ID.make("build"),
        model,
        permissions: [{ action: "subagent", resource: "general", effect: "allow" }],
        metadata: { knowledgeMaintenance: true },
      }));
      if (parent.model?.providerID !== model.providerID || parent.model.id !== model.id ||
          parent.model.variant !== model.variant) {
        yield* ctx.session.switchModel({ sessionID: parent.id, model });
      }
      const [hour, minute] = settings.schedule.split(":");
      const cron = `${Number(minute)} ${Number(hour)} * * *`;
      const tz = settings.timezone === "local" ? Intl.DateTimeFormat().resolvedOptions().timeZone : settings.timezone;
      const existing = owned.find(item =>
        (item.status === "active" || item.status === "paused") &&
        item.sessionID === parent.id && item.trigger.type === "cron" &&
        item.trigger.cron === cron && item.trigger.tz === tz &&
        item.action.type === "prompt" && item.action.prompt === prompt
      );
      const current = existing ?? (yield* automation.create({
        sessionID: parent.id,
        name: automationName,
        trigger: { type: "cron", cron, tz },
        action: { type: "prompt", prompt, to: { session: parent.id } },
      }));
      // Only retire the old schedule once its replacement is durable.
      for (const item of owned) {
        if (item.id !== current.id) {
          yield* automation.delete({ automationID: item.id });
        }
      }
    });

    yield* watchAppliedSettingsAs(root, packageName, Settings).pipe(
      Stream.runForEach(result => Result.isFailure(result)
        ? Effect.logWarning("knowledge_maintenance.settings_failed", result.failure)
        : reconcile(result.success.maintenance).pipe(Effect.catch(error => Effect.logError("knowledge_maintenance.reconcile_failed", error)))),
      Effect.catchCauseIf(cause => !Cause.hasInterrupts(cause), cause => Effect.logError("knowledge_maintenance.watch_failed", cause)),
      Effect.forkScoped({ startImmediately: true }),
    );
  });
