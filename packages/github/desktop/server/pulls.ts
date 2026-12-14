import { Option, Schema } from "effect";
import { jiraLinks, Repository } from "../../jira.ts";
import type { Jira } from "../../jira.ts";
import type { Data, Viewer } from "./gh.ts";
import type { Target } from "./request.ts";

export const Timestamp = Schema.String.check(Schema.isPattern(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/), Schema.makeFilter(value => Number.isFinite(Date.parse(value))));
export const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isInt32());
export const NumberField = Count.check(Schema.isGreaterThan(0));
export const Text = Schema.NonEmptyString.check(Schema.isMaxLength(1024));
export const clean = (text: string) => text.replaceAll(/[\p{Cc}\p{Cf}]/gu, " ");
const Id = Schema.NonEmptyString.check(Schema.isMaxLength(256));
const State = Schema.String.check(Schema.isPattern(/^[A-Z_]{1,64}$/));
const SHA = Schema.String.check(Schema.isPattern(/^[0-9a-f]{40,64}$/i));
const Login = Schema.String.check(Schema.isPattern(/^[\w[\]-]{1,100}$/));
const Actor = Schema.Struct({ login: Login, id: Schema.optionalKey(Id) });
const Pull = Schema.Struct({
  __typename: Schema.Literal("PullRequest"), id: Id, number: NumberField, title: Text, updatedAt: Timestamp, headRefOid: SHA,
  state: Schema.Literals(["OPEN", "CLOSED", "MERGED"]), isDraft: Schema.Boolean,
  headRefName: Schema.optionalKey(Text), body: Schema.optionalKey(Schema.String),
  author: Schema.NullOr(Actor), viewerDidAuthor: Schema.Boolean, reviewDecision: Schema.optionalKey(Schema.NullOr(State)),
  repository: Schema.Struct({
    nameWithOwner: Repository, isPrivate: Schema.Boolean,
    owner: Schema.optionalKey(Schema.Struct({ __typename: Schema.String })),
  }),
  statusCheckRollup: Schema.optionalKey(Schema.Unknown),
});
const Page = Schema.Struct({
  hasNextPage: Schema.Boolean,
  endCursor: Schema.optionalKey(Schema.NullOr(Schema.NonEmptyString.check(Schema.isMaxLength(1024)))),
});
const Results = Schema.Struct({
  pageInfo: Page, nodes: Schema.Array(Schema.Unknown).check(Schema.isMaxLength(25)),
  issueCount: Schema.optionalKey(Count),
});
const StateCounts = Schema.Array(Schema.Struct({ state: State, count: Count })).check(Schema.isMaxLength(64));
const Rollup = Schema.Struct({
  state: State, commit: Schema.Struct({ oid: SHA }),
  contexts: Schema.Struct({
    totalCount: Count,
    checkRunCountsByState: Schema.optionalKey(Schema.NullOr(StateCounts)),
    statusContextCountsByState: Schema.optionalKey(Schema.NullOr(StateCounts)),
    pageInfo: Schema.optionalKey(Page),
    nodes: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.Unknown).check(Schema.isMaxLength(50)))),
  }),
});
const Context = Schema.Union([
  Schema.Struct({
    __typename: Schema.Literal("CheckRun"), id: Id, name: Text, status: State,
    conclusion: Schema.optionalKey(Schema.NullOr(State)), isRequired: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
    startedAt: Schema.optionalKey(Schema.NullOr(Timestamp)), completedAt: Schema.optionalKey(Schema.NullOr(Timestamp)),
    checkSuite: Schema.optionalKey(Schema.NullOr(Schema.Struct({
      workflowRun: Schema.optionalKey(Schema.NullOr(Schema.Struct({
        runNumber: NumberField, runAttempt: NumberField, url: Text,
        workflow: Schema.optionalKey(Schema.NullOr(Schema.Struct({ name: Text }))),
      }))),
    }))),
  }),
  Schema.Struct({
    __typename: Schema.Literal("StatusContext"), id: Id, context: Text, state: State,
    isRequired: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
  }),
]);
const Detail = Schema.Struct({
  ...Pull.fields,
  baseRefName: Text, headRefName: Text, changedFiles: Count, additions: Count, deletions: Count,
  mergeable: State, mergeStateStatus: State, isInMergeQueue: Schema.optionalKey(Schema.Boolean),
  closedAt: Schema.optionalKey(Schema.NullOr(Timestamp)), mergedAt: Schema.optionalKey(Schema.NullOr(Timestamp)),
  mergedBy: Schema.optionalKey(Schema.NullOr(Actor)),
  latestReviews: Schema.optionalKey(Schema.Unknown), reviewRequests: Schema.optionalKey(Schema.Unknown),
});
const Review = Schema.Struct({ author: Actor, state: State });
const Request = Schema.Struct({ requestedReviewer: Schema.Union([Actor, Schema.Struct({ slug: Text })]) });
const decodeRepo = Schema.decodeUnknownOption(Schema.Struct({ pullRequest: Detail }));

const failed = new Set(["ACTION_REQUIRED", "FAILURE", "ERROR", "TIMED_OUT", "STARTUP_FAILURE"]);
const live = new Set(["PENDING", "EXPECTED", "IN_PROGRESS", "QUEUED", "WAITING", "REQUESTED"]);
const priority = (state: string) => failed.has(state) ? 0 : live.has(state) ? 1 : 2;

function checks(pr: typeof Pull.Type, unavailable: Set<string>, denied: boolean) {
  if (pr.statusCheckRollup === null && !denied) {
    return { summary: { state: "NONE", total: 0, passed: 0, failed: 0, pending: 0 } };
  }
  const rollup = Option.getOrUndefined(Schema.decodeUnknownOption(Rollup)(pr.statusCheckRollup));

  if (!rollup || rollup.commit.oid !== pr.headRefOid) {
    unavailable.add("checks");
    return { summary: null };
  }
  const { totalCount, checkRunCountsByState, statusContextCountsByState } = rollup.contexts;
  const summary = { state: rollup.state, total: totalCount, passed: 0, failed: 0, pending: 0 };
  let counted = 0;

  for (const { state, count } of [...checkRunCountsByState ?? [], ...statusContextCountsByState ?? []]) {
    counted += count;
    if (state === "SUCCESS") {
      summary.passed += count;
    }
    if (failed.has(state)) {
      summary.failed += count;
    }
    if (live.has(state)) {
      summary.pending += count;
    }
  }
  if (counted !== totalCount) {
    unavailable.add("check counts");
  }

  return {
    summary: counted === totalCount ? summary : { state: rollup.state, total: totalCount, passed: null, failed: null, pending: null },
    contexts: rollup.contexts,
  };
}

function row(pr: typeof Pull.Type, links: Jira, unavailable: Set<string>, denied: boolean) {
  const repo = pr.repository.nameWithOwner;
  const issues = jiraLinks(links, repo, pr.repository.owner?.__typename === "Organization", pr.title, pr.headRefName ?? "", pr.body ?? "");
  const state = pr.state === "MERGED" ? "merged" : pr.state === "CLOSED" ? "closed" : pr.isDraft ? "draft" : "open";
  const { summary, contexts } = checks(pr, unavailable, denied);

  if (pr.reviewDecision === undefined) {
    unavailable.add("reviews");
  }
  return {
    contexts,
    row: {
      repo, number: pr.number, title: clean(pr.title), url: `https://github.com/${repo}/pull/${pr.number}`,
      private: pr.repository.isPrivate, author: pr.author?.login ?? "Unknown", state, updatedAt: pr.updatedAt,
      sha: pr.headRefOid, review: pr.reviewDecision ?? null, checks: summary,
      jira: issues[0], issues,
    },
  };
}

function next(info: typeof Page.Type | undefined, unavailable: Set<string>) {
  if (!info?.hasNextPage) {
    return;
  }
  if (!info.endCursor) {
    unavailable.add("next page");
  }
  return info.endCursor ?? undefined;
}

export function list(target: Extract<Target, { path: "/pulls" | "/related" }>, links: Jira, result: {
  data: Data; viewer: Viewer; unavailable: Set<string>; missingChecks: Set<number>; ssoPulls: Set<number>;
}) {
  const { data, viewer, unavailable, missingChecks } = result;
  const search = target.path === "/related" || !!target.repo || !!target.q || target.state !== "all";
  const results = Option.getOrUndefined(Schema.decodeUnknownOption(Results)(search ? data.search : viewer.pullRequests));

  if (!results) {
    return;
  }
  const rows = [];
  const seen = new Set<string>();
  let ssoHidden = 0;

  const recent = target.path === "/related" ? Option.getOrUndefined(Schema.decodeUnknownOption(Results)(data.recent)) : undefined;
  if (target.path === "/related" && !recent) {
    unavailable.add("recent branches");
  }
  for (const [index, node] of [...results.nodes, ...recent?.nodes ?? []].entries()) {
    if (!search && node === null && result.ssoPulls.has(index)) {
      ssoHidden++;
      continue;
    }
    const pr = Option.getOrUndefined(Schema.decodeUnknownOption(Pull)(node));

    if (!pr) {
      unavailable.add("pull requests");
      continue;
    }
    const { row: item } = row(pr, links, unavailable, missingChecks.has(index));

    if (target.path === "/related") {
      if (item.jira && item.jira.site !== target.site) {
        continue;
      }
    } else {
      if (!pr.viewerDidAuthor || pr.author?.id !== viewer.id) {
        unavailable.add("authorship");
        continue;
      }
      if (target.repo && target.repo !== item.repo.toLowerCase()) {
        continue;
      }
      if (target.state !== "all" && target.state !== item.state) {
        continue;
      }
      if (target.q?.startsWith("#") && item.number !== Number(target.q.slice(1))) {
        continue;
      }
    }
    const key = target.path === "/related" ? item.url.toLowerCase() : pr.id;
    if (!seen.has(key)) {
      seen.add(key);
      rows.push(item);
    }
  }
  const capped = (results.issueCount ?? 0) > 1000;
  const coverage = capped ? "First 1,000 matches · narrow your search" : target.path === "/related" ? "Indexed titles and descriptions · branches of 25 recently updated PRs per scope batch"
    : search ? "GitHub search index" : "Visible authored pull requests";

  return { value: { rows, ssoHidden: ssoHidden || undefined }, coverage, after: next(results.pageInfo, unavailable), ttl: 60_000 };
}

function context(item: typeof Context.Type, repo: string) {
  if (item.__typename === "StatusContext") {
    return { id: item.id, name: clean(item.context), state: item.state, required: item.isRequired };
  }
  const run = item.checkSuite?.workflowRun;
  const prefix = `https://github.com/${repo}/actions/runs/`;
  const url = run?.url.startsWith(prefix) && /^[1-9]\d*$/.test(run.url.slice(prefix.length)) ? run.url : undefined;

  return {
    id: item.id, name: clean(item.name), state: item.conclusion ?? item.status, required: item.isRequired,
    startedAt: item.startedAt, completedAt: item.completedAt, workflow: run?.workflow && clean(run.workflow.name),
    run: run?.runNumber, attempt: run?.runAttempt, url,
  };
}

function reviews<A>(input: unknown, schema: Schema.Decoder<A>, unavailable: Set<string>) {
  const results = Option.getOrUndefined(Schema.decodeUnknownOption(Results)(input));
  const items = [];

  if (!results || results.pageInfo.hasNextPage) {
    unavailable.add("reviews");
  }
  for (const node of results?.nodes ?? []) {
    const item = Schema.decodeUnknownOption(schema)(node);
    if (Option.isSome(item)) {
      items.push(item.value);
    } else {
      unavailable.add("reviews");
    }
  }
  return items;
}

export function detail(target: Extract<Target, { path: "/pull" }>, data: Data, links: Jira, unavailable: Set<string>) {
  const pr = Option.getOrUndefined(decodeRepo(data.repository))?.pullRequest;

  if (!pr || pr.repository.nameWithOwner.toLowerCase() !== target.repo || pr.number !== target.number) {
    return;
  }
  const { row: item, contexts } = row(pr, links, unavailable, unavailable.has("checks"));
  const checks = new Map<string, ReturnType<typeof context>>();

  if (contexts && (!contexts.nodes || !contexts.pageInfo)) {
    unavailable.add("checks");
  }
  for (const node of contexts?.nodes ?? []) {
    const check = Option.getOrUndefined(Schema.decodeUnknownOption(Context)(node));

    if (check) {
      checks.set(check.id, context(check, item.repo));
    } else {
      unavailable.add("checks");
    }
  }
  const value = {
    row: item, base: clean(pr.baseRefName), head: clean(pr.headRefName),
    changedFiles: pr.changedFiles, additions: pr.additions, deletions: pr.deletions,
    mergeable: pr.mergeable, mergeStateStatus: pr.mergeStateStatus, isInMergeQueue: pr.isInMergeQueue,
    closedAt: pr.closedAt, mergedAt: pr.mergedAt, mergedBy: pr.mergedBy?.login,
    contexts: [...checks.values()].sort((a, b) => priority(a.state) - priority(b.state) || a.name.localeCompare(b.name)),
    reviews: reviews(pr.latestReviews, Review, unavailable).map(r => ({ login: r.author.login, state: r.state })),
    requested: reviews(pr.reviewRequests, Request, unavailable).map(({ requestedReviewer: who }) => "slug" in who ? clean(who.slug) : who.login),
  };

  return {
    value, coverage: "Current head · latest five reviews and requests", after: next(contexts?.pageInfo, unavailable),
    head: `${pr.id}:${pr.headRefOid}`, ttl: pr.state === "OPEN" ? 20_000 : 600_000,
  };
}
