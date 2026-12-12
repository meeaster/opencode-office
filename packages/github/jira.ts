import { Schema } from "effect";

export const Repository = Schema.String.check(Schema.isPattern(/^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?\/(?!\.{1,2}$)[\w.-]{1,100}$/i));
const organization = /^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?\/\*$/i;

export const Site = Schema.String.check(Schema.isMaxLength(270), Schema.makeFilter(text => {
  if (!/^https:\/\/(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+[a-z][a-z\d-]{0,61}[a-z\d](?::[1-9]\d{0,4})?\/?$/i.test(text)) {
    return false;
  }
  const url = URL.parse(text);

  return url !== null && url.hostname.length <= 253;
}, { message: "expected an HTTPS site origin" }));

export const Jira = Schema.Array(Schema.Struct({
  repository: Schema.Union([Repository, Schema.String.check(Schema.isPattern(organization))]),
  site: Site,
})).check(Schema.makeFilter(links => new Set(links.map(link => link.repository.toLowerCase())).size === links.length || "duplicate Jira repository mapping"));

export type Jira = typeof Jira.Type;

const key = "[A-Z][A-Z0-9_]{1,31}-[1-9][0-9]{0,11}";
export const Key = Schema.String.check(Schema.isPattern(new RegExp(`^${key}$`)));
const leading = new RegExp(`^\\s*(?:\\[(${key})\\]|(${key}))(?=[:\\s]|$)`);

export function jiraLink(links: Jira, repo: string, isOrg: boolean, title: string) {
  const match = leading.exec(title);

  if (!match) {
    return;
  }
  const exact = repo.toLowerCase();
  const scope = `${exact.split("/")[0]}/*`;
  const link = links.find(link => link.repository.toLowerCase() === exact)
    ?? (isOrg && links.find(link => link.repository.toLowerCase() === scope));

  if (!link) {
    return;
  }
  const site = new URL(link.site).origin;
  const key = match[1] ?? match[2];

  return { key, site, url: `${site}/browse/${key}` };
}
