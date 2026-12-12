import { Option, Schema } from "effect";
import { Repository } from "../../jira.ts";
import type { Viewer } from "./gh.ts";
import { clean, Count, NumberField, Text, Timestamp } from "./pulls.ts";

const Repo = Schema.Struct({ nameWithOwner: Repository });
const Item = Schema.Struct({ repository: Repo, number: NumberField, title: Text });
const Commit = Schema.Struct({ occurredAt: Timestamp, commitCount: Count });
const Event = Schema.Struct({ occurredAt: Timestamp, issue: Schema.optionalKey(Item), pullRequest: Schema.optionalKey(Item) });
const Group = Schema.Struct({
  nodes: Schema.Array(Schema.Unknown).check(Schema.isMaxLength(25)),
  pageInfo: Schema.Struct({ hasNextPage: Schema.Boolean }),
});
const Commits = Schema.Struct({ repository: Repo, contributions: Group });
const Collection = Schema.Struct({
  hasAnyRestrictedContributions: Schema.optionalKey(Schema.Boolean),
  contributionCalendar: Schema.optionalKey(Schema.NullOr(Schema.Struct({
    weeks: Schema.Array(Schema.Struct({
      contributionDays: Schema.Array(Schema.Struct({ date: Schema.String, contributionCount: Count })),
    })),
  }))),
  commitContributionsByRepository: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.NullOr(Commits)).check(Schema.isMaxLength(25)))),
  pullRequestContributions: Schema.optionalKey(Schema.NullOr(Group)),
  pullRequestReviewContributions: Schema.optionalKey(Schema.NullOr(Group)),
  issueContributions: Schema.optionalKey(Schema.NullOr(Group)),
});

interface Activity {
  repo: string;
  commits: number;
  issues: number;
  pulls: number;
  reviews: number;
  items: Array<{ kind: string; title: string; date: string; url: string }>;
}

export function contributions(viewer: Viewer, start: string, end: string, unavailable: Set<string>) {
  const collection = Option.getOrUndefined(Schema.decodeUnknownOption(Collection)(viewer.contributionsCollection));

  if (!collection) {
    return;
  }
  const calendar = new Map<string, number>();
  const groups = new Map<string, Activity>();
  const group = (repo: string) => {
    const value = groups.get(repo) ?? { repo, commits: 0, issues: 0, pulls: 0, reviews: 0, items: [] };
    groups.set(repo, value);
    return value;
  };
  const inRange = (time: string) => Date.parse(time) >= Date.parse(start) && Date.parse(time) <= Date.parse(end);

  for (const week of collection.contributionCalendar?.weeks ?? []) {
    for (const day of week.contributionDays) {
      calendar.set(day.date, day.contributionCount);
    }
  }
  const days = Array.from({ length: 14 }, (_, i) => {
    const date = new Date(Date.parse(start) + i * 86_400_000).toISOString().slice(0, 10);
    const count = calendar.get(date) ?? null;

    if (count === null) {
      unavailable.add("calendar");
    }
    return { date, count };
  });

  const commits = collection.commitContributionsByRepository;
  if (!commits || commits.length === 25) {
    unavailable.add("commit coverage");
  }
  if (collection.hasAnyRestrictedContributions) {
    unavailable.add("restricted activity");
  }
  for (const entry of commits ?? []) {
    if (!entry || entry.contributions.pageInfo.hasNextPage) {
      unavailable.add("commit coverage");
    }
    if (!entry) {
      continue;
    }
    for (const node of entry.contributions.nodes) {
      const commit = Option.getOrUndefined(Schema.decodeUnknownOption(Commit)(node));

      if (!commit) {
        unavailable.add("commits");
      } else if (inRange(commit.occurredAt)) {
        group(entry.repository.nameWithOwner).commits += commit.commitCount;
      }
    }
  }
  for (const [field, kind, connection] of [
    ["pulls", "Pull request", collection.pullRequestContributions],
    ["reviews", "Review", collection.pullRequestReviewContributions],
    ["issues", "Issue", collection.issueContributions],
  ] as const) {
    if (!connection || connection.pageInfo.hasNextPage) {
      unavailable.add(field);
    }
    for (const node of connection?.nodes ?? []) {
      const event = Option.getOrUndefined(Schema.decodeUnknownOption(Event)(node));
      const item = field === "issues" ? event?.issue : event?.pullRequest;

      if (!item || !event) {
        unavailable.add(field);
        continue;
      }
      if (!inRange(event.occurredAt)) {
        continue;
      }
      const repo = item.repository.nameWithOwner;
      const path = field === "issues" ? "issues" : "pull";
      const bucket = group(repo);
      bucket[field]++;
      bucket.items.push({ kind, title: clean(item.title), date: event.occurredAt, url: `https://github.com/${repo}/${path}/${item.number}` });
    }
  }
  const repos = [...groups.values()];
  for (const repo of repos) {
    repo.items.sort((a, b) => b.date.localeCompare(a.date));
  }

  return { value: { start, end, days, repos }, coverage: "GitHub calendar · up to 25 commit repositories and 25 items per kind", ttl: 600_000 };
}
