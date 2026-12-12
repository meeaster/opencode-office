import type { Target } from "./request.ts";

const viewer = "viewer { id login } rateLimit { cost remaining resetAt }";
const page = "pageInfo { hasNextPage endCursor }";
const fields = `
  __typename id number title state isDraft updatedAt headRefOid reviewDecision viewerDidAuthor
  author { login ... on User { id } }
  repository { nameWithOwner isPrivate owner { __typename } }`;
const counts = `
  totalCount
  checkRunCountsByState { state count }
  statusContextCountsByState { state count }`;
const summary = `${fields}
  statusCheckRollup { state commit { oid } contexts(first: 1) { ${counts} } }`;

const authored = `query Pulls($after: String) {
  rateLimit { cost remaining resetAt }
  viewer {
    id login
    pullRequests(first: 25, after: $after, orderBy: {field: UPDATED_AT, direction: DESC}) {
      ${page} nodes { ${summary} }
    }
  }
}`;

const search = `query Search($query: String!, $after: String) {
  ${viewer}
  search(type: ISSUE, query: $query, first: 25, after: $after) {
    issueCount ${page} nodes { ... on PullRequest { ${summary} } }
  }
}`;

const pull = `query Pull($owner: String!, $name: String!, $number: Int!, $after: String) {
  ${viewer}
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      ${fields}
      baseRefName headRefName changedFiles additions deletions mergeable mergeStateStatus isInMergeQueue
      closedAt mergedAt mergedBy { login }
      latestReviews(first: 5) { ${page} nodes { author { login } state } }
      reviewRequests(first: 5) {
        ${page}
        nodes { requestedReviewer { ... on Actor { login } ... on Team { slug } } }
      }
      statusCheckRollup {
        state commit { oid }
        contexts(first: 50, after: $after) {
          ${counts} ${page}
          nodes {
            __typename
            ... on CheckRun {
              id name status conclusion startedAt completedAt isRequired(pullRequestNumber: $number)
              checkSuite { workflowRun { runNumber runAttempt url workflow { name } } }
            }
            ... on StatusContext { id context state isRequired(pullRequestNumber: $number) }
          }
        }
      }
    }
  }
}`;

const item = "number title repository { nameWithOwner }";
const contributions = `query Contributions($start: DateTime!, $now: DateTime!) {
  rateLimit { cost remaining resetAt }
  viewer {
    id login
    contributionsCollection(from: $start, to: $now) {
      hasAnyRestrictedContributions
      contributionCalendar { weeks { contributionDays { date contributionCount } } }
      commitContributionsByRepository(maxRepositories: 25) {
        repository { nameWithOwner }
        contributions(first: 14) { ${page} nodes { occurredAt commitCount } }
      }
      pullRequestContributions(first: 25) { ${page} nodes { occurredAt pullRequest { ${item} } } }
      pullRequestReviewContributions(first: 25) { ${page} nodes { occurredAt pullRequest { ${item} } } }
      issueContributions(first: 25) { ${page} nodes { occurredAt issue { ${item} } } }
    }
  }
}`;

const qualifier = {
  all: "", open: "is:open draft:false", draft: "is:open draft:true",
  closed: "is:closed is:unmerged", merged: "is:merged",
};

export interface Query {
  readonly query: string;
  readonly variables: Record<string, string | number | null>;
}

export const confirm: Query = { query: `query Viewer { ${viewer} }`, variables: {} };

export function document(target: Target, after: string | null, now: number): Query {
  switch (target.path) {
    case "/pull": {
      const [owner, name] = target.repo.split("/");

      return { query: pull, variables: { owner, name, number: target.number, after } };
    }
    case "/pulls": {
      const { repo, q, state } = target;

      if (!repo && !q && state === "all") {
        return { query: authored, variables: { after } };
      }
      const term = q?.startsWith("#") ? q.slice(1) : q && `in:title "${q}"`;
      const query = ["is:pr author:@me sort:updated-desc", qualifier[state], repo && `repo:${repo}`, term].filter(Boolean).join(" ");

      return { query: search, variables: { query, after } };
    }
    case "/related": {
      const scopes = target.repositories.map(repo => repo.endsWith("/*") ? `org:${repo.slice(0, -2)}` : `repo:${repo}`);
      const query = `is:pr sort:updated-desc ${scopes.join(" ")} in:title "${target.key}"`;

      return { query: search, variables: { query, after } };
    }
    case "/contributions": {
      const start = new Date(now - 13 * 86_400_000);
      start.setUTCHours(0, 0, 0, 0);

      return { query: contributions, variables: { start: start.toISOString(), now: new Date(now).toISOString() } };
    }
  }
}
