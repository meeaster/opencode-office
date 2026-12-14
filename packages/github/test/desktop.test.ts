import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Fiber, Latch, Schema } from "effect";
import { TestClock } from "effect/testing";
import { desktop } from "@office/core/desktop/handles";
import { atTime, run } from "../../../test/support/effect.ts";
import { fakeMise, pinnedWorld } from "../../../test/support/mise.ts";
import { unitProject, writeUnit } from "../../../test/support/typed-unit.ts";
import { githubApi } from "../desktop/server/api.ts";
import type { Data } from "../desktop/server/gh.ts";
import { reader } from "../desktop/server/reader.ts";
import { parse } from "../desktop/server/request.ts";
import { Jira, jiraLinks } from "../jira.ts";
import type { Query } from "../desktop/server/queries.ts";

const site = "https://example.atlassian.net";
const repo = "pathkit/relay";
const links = [{ repository: "pathkit/*", site: "https://org.example.org" }, { repository: repo, site }];
const all = "/pulls?state=all";
const pull = "/pull?repo=pathkit%2Frelay&number=482";
const related = `/related?site=${encodeURIComponent(site)}&key=APP-142`;
const viewer = { id: "user1", login: "alex" };
const updatedAt = "2026-01-14T16:00:00Z";
const now = Date.parse(updatedAt);
const sha = "a".repeat(40);
const pr = {
  __typename: "PullRequest", id: "pr482", title: "[APP-142] Fix authentication timeout", number: 482,
  repository: { nameWithOwner: repo, isPrivate: true, owner: { __typename: "Organization" } },
  viewerDidAuthor: true, author: viewer, state: "OPEN", isDraft: false, updatedAt,
  headRefOid: sha, reviewDecision: "APPROVED", statusCheckRollup: null,
};
const other = {
  ...pr, id: "pr491", number: 491, title: "APP-142: Update authentication tests",
  author: { id: "user2", login: "sam" }, viewerDidAuthor: false,
};
const page = (nodes: ReadonlyArray<unknown>, endCursor?: string) => ({ nodes, pageInfo: { hasNextPage: !!endCursor, endCursor } });
const json = (data: Data, errors?: ReadonlyArray<unknown>) => `HTTP/2.0 200 OK\r\n\r\n${JSON.stringify({ data, errors })}`;
const feed = json({ viewer: { ...viewer, pullRequests: page([pr]) } });

function intent(path: string) {
  const url = new URL(path, "http://localhost");
  const parsed = parse(url.pathname, url, links);

  if (!parsed) {
    throw new Error(`Invalid test path: ${path}`);
  }
  return parsed;
}

function fixture(answer: (query: Query) => string) {
  const queries: Array<Query> = [];
  const read = reader(links, (_, query) => Effect.sync(() => {
    queries.push(query);
    return answer(query);
  }));

  return { queries, get: (path: string) => read("office", intent(path)) };
}

test("only selecting Desktop offers the GitHub page and read API", async () => {
  const root = mkdtempSync(join(tmpdir(), "github-selection-"));
  try {
    for (const enabled of [false, true]) {
      const dir = join(root, enabled ? "with" : "without");
      writeUnit(dir, {
        imports: `import { GitHub } from "@office/core/github";
          import { Desktop } from "@office/core/desktop";
          import { Systemd } from "@office/core/systemd";`,
        program: `yield* GitHub({ jira: ${JSON.stringify(links)} });${enabled ? " yield* Systemd(); yield* Desktop();" : ""}`,
      });
      const world = pinnedWorld(join(dir, "office.ts"));
      const registry = { ...world.registry, actionlint: "aqua:rhysd/actionlint", shellcheck: "aqua:koalaman/shellcheck", zizmor: "aqua:zizmorcore/zizmor", act: "aqua:nektos/act" };
      const { gather } = await run(unitProject(dir).pipe(Effect.provide(fakeMise({ ...world, registry }).layer)));
      const pages = gather.entries(desktop.pages).filter(entry => entry.owner === "github");
      const apis = gather.entries(desktop.apis).filter(entry => entry.owner === "github");

      expect(pages.map(entry => entry.value.directory)).toEqual(enabled ? ["desktop/ui"] : []);
      expect(apis).toHaveLength(enabled ? 1 : 0);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Jira origins are explicit and repository overrides take precedence over organization links", () => {
  const valid = Schema.is(Jira);

  for (const origin of ["http://jira.example.org", "https://a@jira.example.org", `${site}/issues`, `${site}#`, `${site}?`, `${site}:70000`, "https://127.0.0.1"]) {
    expect(valid([{ repository: repo, site: origin }])).toBe(false);
  }
  expect(valid([...links, { repository: "PathKit/Relay", site }])).toBe(false);
  expect(valid([{ repository: "*/relay", site }])).toBe(false);
  expect(valid(links)).toBe(true);
  expect(jiraLinks(links, repo, true, "Fix APP-142", "fix/APP-27-cache",
    `APP-27 ${site}/browse/APP-19?x https://wrong.example.org/browse/APP-17 APP-12x _APP-12`)
    .map(issue => issue.key)).toEqual(["APP-142", "APP-27", "APP-19"]);
  expect(jiraLinks(links, "Pathkit/Relay", true, pr.title)[0]).toEqual({ site, key: "APP-142", url: `${site}/browse/APP-142` });
  expect(jiraLinks(links, "pathkit/core", true, other.title)[0]?.site).toBe("https://org.example.org");
  expect(jiraLinks(links, "pathkit/core", false, pr.title)[0]).toBeUndefined();
  for (const title of ["APP-0142", "APP-142.example.org", "[APP-142](https://wrong.example.org/browse/APP-142)", "app-142"]) {
    expect(jiraLinks(links, repo, true, title)[0]).toBeUndefined();
  }
});

test("only valid requests reach the integrity-checked CLI; GraphQL data survives a nonzero exit without leaking diagnostics", async () => {
  const dir = mkdtempSync(join(tmpdir(), "github-reader-"));
  const tools = join(dir, "tools");
  const generation = join(tools, "installed");
  const path = join(generation, "gh");
  const marker = join(dir, "called");
  const body = json({ viewer: { ...viewer, pullRequests: page([pr, { ...pr, id: "second", number: 483 }]) } }, [
    { type: "FORBIDDEN", path: ["viewer", "pullRequests", "nodes", 0, "statusCheckRollup"], message: "secret" },
  ]);
  const script = `#!/bin/sh
touch '${marker}'
test "$*" = 'api graphql --hostname github.com --include --input -' || exit 2
test "$GH_PROMPT_DISABLED" = 1 && test -z "$GH_TOKEN$GITHUB_TOKEN$GH_DEBUG$GH_HOST" || exit 2
grep -q 'query Pulls' || exit 2
if test -f '${marker}.overflow'; then printf '%020000d' 1 >&2; fi
echo 'secret' >&2
printf '%s' '${body}'
exit 1
`;
  const sha256 = `sha256:${createHash("sha256").update(script).digest("hex")}`;
  const handle = githubApi(links);
  const request = (route: string, method = "GET") => run(handle({
    office: { name: "test", dir, launcher: "office" },
    request: new Request(`http://localhost/api/github${route}`, { method }), path: route.split("?")[0],
  }));

  try {
    mkdirSync(generation, { recursive: true });
    mkdirSync(join(dir, ".office/runtime"), { recursive: true });
    writeFileSync(path, script, { mode: 0o755 });
    writeFileSync(join(generation, "applied.json"), JSON.stringify({
      tools: { gh: { version: "2.104.0", identity: sha256, names: ["gh"], bin: { gh: { path, sha256 } } } }, highest: {},
    }));
    symlinkSync(generation, join(tools, "current"));
    writeFileSync(join(dir, ".office/runtime/tools.json"), JSON.stringify({ mode: "host", tools }));
    expect((await request(all, "POST")).status).toBe(405);
    expect((await request("/graphql")).status).toBe(404);
    for (const route of [
      `${all}&q=%`, `${all}&q=hello%00`, `${all}&state=open`, `${all}&q=repo%3Afoo`, `${all}&q=a+OR+b`,
      `${all}&q=${"x".repeat(81)}`, `${all}&repo=a%2F..`, `${all}&viewer=me`, `${all}&page=${"0".repeat(32)}`,
      "/pull?repo=a/b&number=0", "/pull?key=xyz", "/contributions?days=3", `${related}x`, related.replace("example", "wrong"),
    ]) {
      expect((await request(route)).status).toBe(400);
    }
    expect(existsSync(marker)).toBe(false);
    const result = await request(all);
    const text = await result.text();
    expect(result.headers.get("cache-control")).toBe("no-store");
    expect(text).not.toContain("secret");
    expect(JSON.parse(text)).toMatchObject({
      status: "partial", unavailable: ["checks"], value: { rows: [{ checks: null, review: "APPROVED" }, { checks: { state: "NONE" } }] },
    });
    writeFileSync(`${marker}.overflow`, "");
    expect(await (await request(`${all}&refresh=1`)).json()).toMatchObject({ status: "blocked", reason: "unavailable" });
    appendFileSync(path, "# drift");
    expect(await (await request(all)).json()).toMatchObject({ status: "blocked", reason: "tool" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SSO-hidden authored PRs count as visibility limits, without masking unrelated failures", async () => {
  const path = ["viewer", "pullRequests", "nodes"];
  const sso = { type: "FORBIDDEN", extensions: { saml_failure: true }, path: [...path, 0] };
  const read = (nodes: ReadonlyArray<unknown>, ...errors: Array<unknown>) =>
    run(fixture(() => json({ viewer: { ...viewer, pullRequests: page(nodes) } }, [sso, ...errors])).get(all));

  expect(await read([null, pr])).toMatchObject({
    status: "ok", value: { ssoHidden: 1, rows: [{ number: 482 }] },
  });
  expect(await read([null, null], { ...sso, path: [...path, 1] })).toMatchObject({
    status: "ok", value: { ssoHidden: 2, rows: [] },
  });
  expect(await read([null, null, pr], { type: "FORBIDDEN", path: [...path, 2, "statusCheckRollup"] })).toMatchObject({
    status: "partial", unavailable: ["checks", "pull requests"], value: { ssoHidden: 1, rows: [{ checks: null }] },
  });
});

test("authored, filtered and related searches verify the results independently of the remote index", async () => {
  const closed = { ...pr, id: "closed", state: "CLOSED", isDraft: true };
  const merged = { ...pr, id: "merged", state: "MERGED", isDraft: true };
  const search = page([pr, other, { ...pr, id: "wrong", number: 500, title: "Unrelated APP-1421" },
    { ...pr, id: "fork", repository: { ...pr.repository, nameWithOwner: "another/relay" } }, closed, merged]);

  const { get, queries } = fixture(query => query.query.includes("query Pulls")
    ? json({ viewer: { ...viewer, pullRequests: page([pr, pr, other, { ...other, viewerDidAuthor: true }]) } })
    : json({ viewer, search }));

  expect(await run(get(all))).toMatchObject({ value: { rows: [{ number: 482 }] }, status: "partial" });
  expect(await run(get("/pulls?state=closed&repo=pathkit%2Frelay&q=%23482"))).toMatchObject({ value: { rows: [{ state: "closed" }] } });
  expect(queries[1].variables.query).toContain("author:@me sort:updated-desc is:closed is:unmerged repo:pathkit/relay 482");
  expect(await run(get("/pulls?state=merged"))).toMatchObject({ value: { rows: [{ state: "merged" }] } });
  expect(await run(get(related))).toMatchObject({ value: { rows: [{ number: 482 }, { number: 491 }] } });
  expect(queries[3].variables.query).toBe('is:pr sort:updated-desc repo:pathkit/relay in:title,body "APP-142"');
});

test("a direct PR can have another author; check cursors stay bound to the resource and head", async () => {
  let oid = sha;
  const { get, queries } = fixture(() => json({ viewer, repository: { pullRequest: {
    ...other, headRefOid: oid, baseRefName: "main", headRefName: "feature", changedFiles: 1, additions: 1, deletions: 0,
    mergeable: "MERGEABLE", mergeStateStatus: "BLOCKED", latestReviews: page([]), reviewRequests: page([{ requestedReviewer: { slug: "team" } }]),
    statusCheckRollup: {
      state: "FAILURE", commit: { oid },
      contexts: {
        totalCount: 3, checkRunCountsByState: [{ state: "FAILURE", count: 1 }, { state: "QUEUED", count: 1 }],
        statusContextCountsByState: [{ state: "SUCCESS", count: 1 }],
        ...page([
          { __typename: "StatusContext", id: "legacy", context: "Coverage", state: "SUCCESS", targetUrl: "https://other.example" },
          { __typename: "CheckRun", id: "failed", name: "Windows", status: "COMPLETED", conclusion: "FAILURE", isRequired: true,
            checkSuite: { workflowRun: { runNumber: 3, runAttempt: 2, url: "https://github.com/other/repo/actions/runs/7" } } },
        ], "privateCursor"),
      },
    },
  } } }));
  const direct = pull.replace("482", "491");
  const reply = await run(get(direct));

  expect(reply).toMatchObject({ status: "ok", value: {
    row: { author: "sam", checks: { failed: 1, passed: 1, pending: 1 } }, requested: ["team"],
    contexts: [{ id: "failed", name: "Windows", state: "FAILURE", required: true, attempt: 2 }, { id: "legacy", state: "SUCCESS" }],
  } });
  expect(JSON.stringify(reply)).not.toMatch(/privateCursor|other\.example|other\/repo/);
  const { value: { next } } = Schema.decodeUnknownSync(Schema.Struct({ value: Schema.Struct({ next: Schema.String }) }))(reply);

  expect(await run(get(`${pull}&page=${next}`))).toEqual("invalid");
  oid = "b".repeat(40);
  expect(await run(get(`${direct}&page=${next}`))).toMatchObject({ status: "partial", value: { row: { sha: oid }, contexts: [] } });
  expect(queries[1].variables.after).toBe("privateCursor");
  expect(await run(get(`${direct}&page=${next}`))).toEqual("invalid");
});

test("cache reuse rechecks the account, expires on demand and drops private data on identity loss", () => run(atTime(now, Effect.gen(function* () {
  let output = feed;
  const { get, queries } = fixture(() => output);
  const first = yield* get(all);

  output = json({ viewer });
  yield* TestClock.adjust("59 seconds");
  expect(yield* get(all)).toEqual(first);
  expect(queries[1].query).toContain("query Viewer");
  output = feed;
  yield* TestClock.adjust("2 seconds");
  expect(yield* get(all)).not.toEqual(first);
  expect(queries[2].query).toContain("query Pulls");
  output = json({ viewer: { ...viewer, id: "other" } });
  expect(yield* get(all)).toMatchObject({ reason: "changed" });
  output = "HTTP/2.0 401 Unauthorized\n\n{}";
  expect(yield* get(all)).toMatchObject({ reason: "auth" });
  output = feed;
  expect(yield* get(all)).toMatchObject({ reason: "auth" });
  expect(yield* get(`${all}&refresh=1`)).toMatchObject({ status: "ok" });
  expect(queries).toHaveLength(6);
}))));

test("a 200 rate error gates other reads and manual refresh through the later deadline", () => run(atTime(now, Effect.gen(function* () {
  const { get, queries } = fixture(() => queries.length === 1
    ? `HTTP/2.0 200 OK\nRetry-After: 20\nX-RateLimit-Remaining: 0\nX-RateLimit-Reset: ${now / 1000 + 90}\n\n{"errors":[{"type":"RATE_LIMITED"}]}`
    : feed);

  expect(yield* get(all)).toMatchObject({ reason: "limited" });
  yield* TestClock.adjust("85 seconds");
  expect(yield* get(`${pull}&refresh=1`)).toMatchObject({ reason: "limited" });
  expect(queries).toHaveLength(1);
  yield* TestClock.adjust("10 seconds");
  expect(yield* get(all)).toMatchObject({ status: "ok" });
  expect(queries).toHaveLength(2);
}))));

test("concurrent reads share one owner; interrupting it releases waiters and the next intent can run", () => run(Effect.scoped(Effect.gen(function* () {
  let calls = 0;
  const started = yield* Latch.make();
  const read = reader([], () => Effect.suspend(() => ++calls === 1 ? Effect.andThen(started.open, Effect.never) : Effect.succeed(feed)));
  const readAll = read("office", intent(all));
  const owner = yield* Effect.forkScoped(readAll);
  yield* started.await;
  const waiter = yield* readAll.pipe(Effect.forkScoped({ startImmediately: true }));

  yield* Fiber.interrupt(owner);
  expect(yield* Fiber.join(waiter)).toMatchObject({ status: "blocked" });
  expect(yield* readAll).toMatchObject({ status: "ok" });
  expect(calls).toBe(2);
}))));

test("contributions cover 14 UTC dates, with the calendar separate from sampled visible activity", () => run(atTime(now, Effect.gen(function* () {
  const event = { occurredAt: updatedAt, pullRequest: { repository: { nameWithOwner: repo }, number: 491, title: other.title } };
  const { get, queries } = fixture(() => json({ viewer: { ...viewer, contributionsCollection: {
    hasAnyRestrictedContributions: true,
    contributionCalendar: { weeks: [{ contributionDays: [{ date: "2026-01-14", contributionCount: 8 }] }] },
    commitContributionsByRepository: [], pullRequestContributions: page([]), issueContributions: page([]),
    pullRequestReviewContributions: page([event, { ...event, occurredAt: "2025-12-31T20:00:00Z" }]),
  } } }));

  const result = yield* get("/contributions");
  expect(queries[0].variables).toEqual({ start: "2026-01-01T00:00:00.000Z", now: "2026-01-14T16:00:00.000Z" });
  expect(result).toMatchObject({
    status: "partial", value: { repos: [{ repo, reviews: 1, items: [{ url: `https://github.com/${repo}/pull/491` }] }] },
  });
  expect(result).toHaveProperty("value.days.13", { date: "2026-01-14", count: 8 });
}))));

test("Jira associations share direct PRs, exact branch and description hits across authors and drop stale matches on refresh", async () => {
  const branch = { ...other, title: "Repair offline maps", headRefName: "fix/APP-142-offline" };
  const linked = { ...pr, title: "Add tests", body: `See ${site}/browse/APP-142 and APP-142. Also APP-29.` };
  const hidden = { ...pr, number: 300, title: "Wrong site", body: "https://foreign.example.org/browse/APP-142" };
  let changed = false;
  const { get, queries } = fixture(query => {
    if (query.query.includes("query Pull(")) {
      return json({ viewer, repository: { pullRequest: {
        ...linked, baseRefName: "main", headRefName: "tests", changedFiles: 1, additions: 2, deletions: 0,
        mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", latestReviews: page([]), reviewRequests: page([]),
      } } });
    }
    return json({ viewer, search: page([hidden]), recent: page([changed ? { ...branch, headRefName: "fix/APP-1425" } : branch]) });
  });

  expect(await run(get(pull))).toMatchObject({ value: { row: { issues: [{ key: "APP-142" }, { key: "APP-29" }] } } });
  const result = await run(get(related));
  expect(result).toMatchObject({ value: { rows: [{ number: 482 }, { number: 491 }] } });
  expect(JSON.stringify(result)).not.toContain("See https:");
  expect(queries[1].variables.scope).toBe("is:pr sort:updated-desc repo:pathkit/relay");
  changed = true;
  expect(await run(get(`${related}&refresh=1`))).toMatchObject({ value: { rows: [] } });
});
