import { Option, Schema } from "effect";
import { Key, Repository, Site } from "../../jira.ts";
import type { Jira } from "../../jira.ts";

const page = Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/)));
const refresh = Schema.optionalKey(Schema.Literal("1"));
const validNumber = (text: string) => /^[1-9]\d{0,9}$/.test(text) && Number(text) <= 2_147_483_647;
const search = Schema.String.check(Schema.isMaxLength(80), Schema.makeFilter(q =>
  q.startsWith("#") ? validNumber(q.slice(1))
    : /^[\p{L}\p{N}][\p{L}\p{N}\p{M}_ .-]*$/u.test(q.trim()) && !/\p{C}|\b(?:AND|OR|NOT)\b/iu.test(q),
));
const Input = Schema.Union([
  Schema.Struct({
    path: Schema.Literal("/pulls"), state: Schema.Literals(["all", "open", "draft", "closed", "merged"]),
    repo: Schema.optionalKey(Repository), q: Schema.optionalKey(search), page, refresh,
  }),
  Schema.Struct({ path: Schema.Literal("/pull"), repo: Repository, number: Schema.String.check(Schema.makeFilter(validNumber)), page, refresh }),
  Schema.Struct({ path: Schema.Literal("/related"), site: Site, key: Key, page, refresh }),
  Schema.Struct({ path: Schema.Literal("/contributions"), refresh }),
]);
const decode = Schema.decodeUnknownOption(Input, { onExcessProperty: "error" });

export function parse(path: string, url: URL, links: Jira) {
  if (url.href.length > 2048 || url.hash || /%(?![a-f\d]{2})/i.test(url.search)) {
    return;
  }
  const params = Object.fromEntries(url.searchParams);

  if (Object.keys(params).length !== url.searchParams.size || Object.hasOwn(params, "path")) {
    return;
  }
  const result = decode({ path, ...params });

  if (Option.isNone(result)) {
    return;
  }
  const input = result.value;
  const intent = { refresh: input.refresh === "1", page: "page" in input ? input.page : undefined };

  switch (input.path) {
    case "/pulls": {
      const q = input.q?.trim().replaceAll(/ +/g, " ");

      return { ...intent, target: { path: input.path, repo: input.repo?.toLowerCase(), state: input.state, q } };
    }
    case "/pull": return { ...intent, target: { path: input.path, repo: input.repo.toLowerCase(), number: Number(input.number) } };
    case "/related": {
      const site = new URL(input.site).origin;
      const repositories = links.filter(link => new URL(link.site).origin === site).map(link => link.repository);

      if (!repositories.length) {
        return;
      }
      return { ...intent, target: { path: input.path, site, key: input.key, repositories } };
    }
    case "/contributions": return { ...intent, target: { path: input.path } };
  }
}

export type Intent = NonNullable<ReturnType<typeof parse>>;
export type Target = Intent["target"];
