// Simulated API replies for the collection's exact pins in isolated tests.
import events from "../../../policy/git.json" with { type: "json" }
import releases from "../../../policy/releases.json" with { type: "json" }

export function githubFixture(url) {
  for (const [key, event] of Object.entries(events)) {
    const full_name = key.slice(7, -41)
    const rev = key.slice(-40)
    if (url === event.metadata) {
      return Response.json(url.includes("/pulls/")
        ? { base: { repo: { full_name } }, merge_commit_sha: rev, merged_at: event.time }
        : { repository: { full_name }, head_sha: rev, created_at: event.time })
    }
    const branch = full_name === "NixOS/nixpkgs" ? "nixos-26.11" : full_name === "nix-community/home-manager" ? "release-26.11" : "HEAD"
    if (url === `https://api.github.com/repos/${full_name}/compare/${branch}...${rev}?per_page=1`) {
      return Response.json({ status: "behind", merge_base_commit: { sha: rev } })
    }
  }
  const pins = Object.values(releases).filter(p => p.url.startsWith("https://github.com/") && p.metadata === url)
  if (pins.length) {
    return Response.json({ draft: false, published_at: pins[0].releaseDate,
      assets: pins.map(p => ({ browser_download_url: p.url, created_at: p.releaseDate, digest: `sha256:${p.hash}` })) })
  }
}
