import { isAbsolute, relative } from "node:path";
import { Schema } from "effect";

const label = Schema.String.check(Schema.isMaxLength(512));
const instant = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 253_402_300_799_999 }));
const sessionId = Schema.String.check(Schema.isPattern(/^ses_[a-zA-Z0-9_-]{1,160}$/));
const trigger = Schema.Union([
  Schema.Struct({ type: Schema.Literal("cron"), cron: label }),
  Schema.Struct({ type: Schema.Literal("every"), every: label }),
  Schema.Struct({ type: Schema.Literal("at"), at: label }),
  Schema.Struct({ type: Schema.Literal("event"), server: label, event: label }),
]);
const automation = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^aut_[a-zA-Z0-9_-]{1,160}$/)),
  name: label,
  directory: Schema.String,
  trigger,
  tz: Schema.optionalKey(label),
  action: Schema.Struct({ type: Schema.Literals(["prompt", "shell", "code"]) }),
  status: Schema.Literals(["active", "paused", "done"]),
  running: Schema.optionalKey(Schema.Boolean),
  runCount: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  lastOutcome: Schema.optionalKey(Schema.Literals(["fired", "failed", "late", "expired", "disabled", "skipped"])),
  lastRunAt: Schema.optionalKey(instant),
  nextDueAt: Schema.optionalKey(instant),
});

export const Automations = Schema.Array(automation);
export const Active = Schema.Record(Schema.String, Schema.Struct({ type: Schema.Literal("running") })).check(
  Schema.makeFilter(value => Object.keys(value).every(Schema.is(sessionId))),
);
export const Jobs = Schema.Array(Schema.Struct({
  kind: Schema.String,
  status: Schema.String,
  sessionID: sessionId,
}));
export const Locations = Schema.Array(Schema.Struct({ directory: Schema.NonEmptyString }));
export const Shells = Schema.Array(Schema.Struct({
  status: Schema.String,
  metadata: Schema.Struct({
    background: Schema.optionalKey(Schema.Boolean),
    sessionID: Schema.optionalKey(sessionId),
  }),
}));
export const Info = Schema.Struct({
  pid: Schema.Int.check(Schema.isGreaterThanOrEqualTo(2)),
  version: Schema.String.check(Schema.isPattern(/^[0-9]+\.[0-9]+\.[0-9]+[\w.+-]{0,64}$/)),
});
export const Session = Schema.Struct({
  id: sessionId,
  title: Schema.optionalKey(Schema.String),
  parentID: Schema.optionalKey(sessionId),
  location: Schema.Struct({ directory: Schema.String }),
  time: Schema.Struct({ created: instant }),
  model: Schema.optionalKey(Schema.Struct({ providerID: label, id: label })),
});

const clean = (value: string) => value.replaceAll(/[\p{Cc}\p{Cf}]/gu, " ").trim();
function location(root: string, dir: string) {
  const path = relative(root, dir);
  if (!isAbsolute(dir) || path === ".." || path.startsWith("../")) {
    return "Outside office";
  }
  return clean(path).slice(0, 512) || "Office root";
}

export const stamp = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");

export function session(root: string, data: typeof Session.Type) {
  return {
    id: data.id, title: clean(data.title ?? "").slice(0, 512) || "Untitled session",
    directory: location(root, data.location.directory), created: stamp(data.time.created),
    model: data.model && clean(`${data.model.providerID} / ${data.model.id}`),
  };
}

export function schedules(root: string, data: typeof Automations.Type) {
  return data.map(item => {
    const t = item.trigger;
    const next = t.type !== "event" && item.status === "active" ? item.nextDueAt : undefined;
    const expression = t.type === "event" ? `${t.server} / ${t.event}` : t.type === "every" ? t.every : t.type === "at" ? t.at : t.cron;
    return {
      id: item.id, name: clean(item.name) || item.id, directory: location(root, item.directory),
      trigger: t.type, expression: clean(expression), zone: item.tz && clean(item.tz),
      action: item.action.type, status: item.status, running: item.running, count: item.runCount,
      outcome: item.lastOutcome, last: item.lastRunAt === undefined ? undefined : stamp(item.lastRunAt),
      next, due: next === undefined ? undefined : stamp(next),
    };
  }).sort((a, b) => Number(a.trigger === "event") - Number(b.trigger === "event")
    || (a.next ?? Infinity) - (b.next ?? Infinity) || a.id.localeCompare(b.id));
}
