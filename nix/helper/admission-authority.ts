import { list, object, parse, string } from "./admission-json.ts"
import { metadata } from "./admission-packages.ts"

export function approvedBranch(repo: string) {
  return repo === "github:NixOS/nixpkgs" ? "nixos-26.11" : repo === "github:nix-community/home-manager" ? "release-26.11" : "HEAD"
}

// Only for a NixOS/nixpkgs input the applied office.update.automaticInputs names.
export const automaticRepo = "github:NixOS/nixpkgs"
export const automaticBranch = "nixos-unstable"

export function compareURL(repo: string, rev: string, branch = approvedBranch(repo)) {
  return `https://api.github.com/repos/${repo.slice(7)}/compare/${branch}...${rev}?per_page=1`
}

export async function reachable(repo: string, rev: string, query = metadata, branch?: string) {
  const url = compareURL(repo, rev, branch)
  const data = parse(await query(url))
  if (!["behind", "identical"].includes(string(data.status)) || object(data.merge_base_commit).sha !== rev) {
    throw new Error("revision not reachable from approved HEAD")
  }
  return url
}

export function eventType(repo: string, url: string) {
  const api = `https://api.github.com/repos/${repo.slice(7)}/`
  const match = url.startsWith(api) && /^(pulls|actions\/runs)\/\d+$/.exec(url.slice(api.length))
  if (!match) { throw new Error("unapproved event authority") }
  return match[1]
}

export async function forge(repo: string, rev: string, url: string, query = metadata) {
  const merge = eventType(repo, url) === "pulls"
  const data = parse(await query(url))
  const origin = merge ? object(object(data.base).repo) : object(data.repository)
  if (string(origin.full_name).toLowerCase() !== repo.slice(7).toLowerCase() ||
      (merge ? data.merge_commit_sha : data.head_sha) !== rev) { throw new Error("forge event mismatch") }
  return { kind: "forge-event" as const, time: string(merge ? data.merged_at : data.created_at),
    metadata: url, reachable: await reachable(repo, rev, query) }
}

export async function assetEvidence(url: string, authority: string, hex: string, published: string) {
  const body = parse(await metadata(authority))
  const asset = list(body.assets).map(object).find(a => a.browser_download_url === url)
  if (body.draft !== false || body.published_at !== published || asset?.digest !== `sha256:${hex}`) {
    throw new Error("release metadata mismatch")
  }
  return { kind: "github-release-api-time", time: published, created: string(asset.created_at), hash: hex, metadata: authority }
}
