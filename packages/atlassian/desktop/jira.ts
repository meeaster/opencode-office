import { Effect, Schema } from "effect";
import type { PackageServices } from "@office/core/sdk";
import { description } from "./description.ts";

export type Read = (args: ReadonlyArray<string>) => Effect.Effect<unknown, string, PackageServices>;
export const Key = Schema.String.check(Schema.isPattern(/^[A-Z][A-Z0-9_]{1,31}-[1-9]\d{0,11}$/));
const Person = Schema.Struct({ accountId: Schema.NonEmptyString, displayName: Schema.optionalKey(Schema.String) });
const Name = Schema.Struct({ name: Schema.String });
const Status = Schema.Struct({
  name: Schema.String, statusCategory: Schema.optionalKey(Schema.Struct({ key: Schema.String })),
});
const Fields = Schema.Struct({
  summary: Schema.String, updated: Schema.String, status: Status,
  creator: Schema.NullOr(Person), assignee: Schema.NullOr(Person),
});
const Reference = Schema.Struct({
  key: Key, fields: Schema.optionalKey(Schema.Struct({ summary: Schema.String, status: Schema.optionalKey(Status) })),
});
const Link = Schema.Struct({
  type: Schema.Struct({ inward: Schema.String, outward: Schema.String }),
  inwardIssue: Schema.optionalKey(Reference), outwardIssue: Schema.optionalKey(Reference),
});
const Issue = Schema.Struct({
  ...Fields.fields, key: Key, url: Schema.String,
  issuetype: Schema.optionalKey(Name), priority: Schema.optionalKey(Schema.NullOr(Name)),
  parent: Schema.optionalKey(Schema.NullOr(Reference)), description: Schema.optionalKey(Schema.Unknown),
  issuelinks: Schema.optionalKey(Schema.Array(Link)),
  comments: Schema.optionalKey(Schema.Array(Schema.Struct({
    author: Schema.optionalKey(Person), created: Schema.String, body: Schema.Unknown,
  }))),
});
const Board = Schema.Struct({ id: Schema.Int, name: Schema.String, type: Schema.Literal("scrum") });
const Sprint = Schema.Struct({
  id: Schema.Int, name: Schema.String, state: Schema.Literal("active"), endDate: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
const page = { startAt: Schema.Int, total: Schema.Int };
const Sprints = Schema.Struct({ ...page, sprints: Schema.Array(Sprint) });
const Issues = Schema.Struct({ ...page, issues: Schema.Array(Schema.Struct({ key: Key, fields: Fields })) });
const fields = Object.keys(Fields.fields).join(",");
const invalid = "Incomplete Jira response. Refresh to try again.";

export function readAs<A>(read: Read, args: ReadonlyArray<string>, schema: Schema.Decoder<A>) {
  return read(args).pipe(Effect.flatMap(data => Schema.decodeUnknownEffect(schema)(data).pipe(Effect.mapError(() => invalid))));
}

function summary(key: string, issue: typeof Fields.Type, me: string) {
  const assigned = issue.assignee?.accountId === me;
  const created = issue.creator?.accountId === me;
  return {
    key, title: issue.summary, status: issue.status.name, category: issue.status.statusCategory?.key,
    updated: Date.parse(issue.updated), assigned, created,
    assignee: assigned ? "You" : issue.assignee === null ? "Unassigned" : issue.assignee.displayName ?? "Unknown",
    creator: created ? "You" : issue.creator?.displayName ?? "Unknown",
  };
}

function pages<T>(load: (offset: number) => Effect.Effect<{
  startAt: number; total: number; items: ReadonlyArray<T>;
}, string, PackageServices>) {
  return Effect.gen(function* () {
    const rows: Array<T> = [];
    for (;;) {
      const { startAt, total, items } = yield* load(rows.length);
      if (startAt !== rows.length || total < 0 || (!items.length && total > startAt)) {
        return yield* Effect.fail(invalid);
      }
      rows.push(...items);
      if (rows.length >= total) {
        return rows;
      }
    }
  });
}

export const board = Effect.fn("atlassian.board")(function* (read: Read, id: number, backlog: boolean, me: string) {
  const [info] = yield* readAs(read, ["jira", "board", "get", "--id", String(id)], Schema.Array(Board));
  if (info?.id !== id) {
    return yield* Effect.fail(invalid);
  }
  const sprints = backlog ? [undefined] : yield* pages(offset =>
    readAs(read, ["jira", "board", "sprints", "query", "--id", String(id), "--state", "active",
      "--start-at", String(offset), "--max-results", "50"], Sprints).pipe(Effect.map(data => ({ ...data, items: data.sprints }))));
  const groups = yield* Effect.forEach(sprints, sprint => Effect.gen(function* () {
    const issues = yield* pages(offset => {
      const args = sprint
        ? ["jira", "sprint", "workitems", "query", "--id", String(sprint.id), "--fields", fields,
          "--start-at", String(offset), "--max-results", "50"]
        : ["jira", "board", "backlog", "query", "--id", String(id),
          "--variables-json", JSON.stringify({ startAt: offset, maxResults: 50 })];
      return readAs(read, args, Issues).pipe(Effect.map(data => ({
        startAt: data.startAt, total: data.total, items: data.issues.map(item => summary(item.key, item.fields, me)),
      })));
    });
    return {
      sprint: sprint?.name, end: sprint?.endDate ? Date.parse(sprint.endDate) : undefined,
      issues: backlog ? issues.filter(issue => issue.assigned || issue.created) : issues,
    };
  }));
  return { id, name: info.name, groups };
});

const adf = Schema.Struct({
  text: Schema.optionalKey(Schema.String), content: Schema.optionalKey(Schema.Array(Schema.Unknown)),
});
function plain(value: unknown, depth = 0): string {
  if (typeof value === "string") {
    return value;
  }
  if (depth > 16 || !Schema.is(adf)(value)) {
    return "";
  }
  return value.text ?? value.content?.map(child => plain(child, depth + 1)).join(depth === 0 ? "\n" : "") ?? "";
}

const ref = (item: typeof Reference.Type) => ({ key: item.key, title: item.fields?.summary, status: item.fields?.status?.name });

export const detail = Effect.fn("atlassian.issue")(function* (read: Read, key: string, site: string, me: string) {
  const [issue] = yield* readAs(read, ["jira", "workitem", "get", key, "--comments", "--fields",
    `${fields},issuetype,priority,parent,description,issuelinks`], Schema.Array(Issue));
  const url = `${site}/browse/${key}`;
  if (issue?.key !== key || issue.url !== url) {
    return yield* Effect.fail(invalid);
  }
  return {
    ...summary(key, issue, me), url, kind: issue.issuetype?.name, priority: issue.priority?.name,
    parent: issue.parent ? ref(issue.parent) : undefined, description: description(issue.description),
    links: issue.issuelinks?.flatMap(link => link.inwardIssue ? [{ ...ref(link.inwardIssue), relation: link.type.inward }]
      : link.outwardIssue ? [{ ...ref(link.outwardIssue), relation: link.type.outward }] : []),
    comments: issue.comments?.map(comment => ({
      author: comment.author?.accountId === me ? "You" : comment.author?.displayName ?? "Unknown",
      at: Date.parse(comment.created), text: plain(comment.body).slice(0, 1000),
    })).sort((a, b) => b.at - a.at).slice(0, 4),
  };
});
