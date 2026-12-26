// A loopback TLS origin for both the helper's GitHub API calls and Nix's
// GitHub archive fetcher. Only actual commits reachable in the fixture exist.
import { appendFileSync } from "node:fs"
import { execFileSync } from "node:child_process"
import { githubFixture } from "./admission/github.mjs"
const git = (...args) => execFileSync("git", ["-C", "upstream", ...args], {encoding:"utf8"}).trim()
const log = line => appendFileSync("events", line + "\n")
globalThis.Bun.serve({
  hostname: "127.0.0.1", port: 443, tls: {key:globalThis.Bun.file("key"), cert:globalThis.Bun.file("cert")},
  fetch(req) {
    const {hostname, pathname} = new URL(req.url)
    log(`${hostname} ${pathname}`)
    const history = git("log", "--format=%H %cI").split("\n").map(line => {
      const [sha, date] = line.split(" ")
      return {sha,commit:{committer:{date:new Date(date).toISOString().replace(".000Z","Z")}}}
    })
    if (hostname === "static.rust-lang.org" && pathname === "/dist/fixture.sha256") {
      return new Response("1".repeat(64) + "  fixture\n")
    }
    const base = "/repos/example/ticker"
    if (hostname === "api.github.com") {
      const github = githubFixture(req.url)
      if (github) { return github }
      if (pathname === base+"/commits") { return Response.json(history) }
      for (const commit of history) {
        if (pathname === base+"/commits/"+commit.sha) { return Response.json(commit) }
        if (pathname === base+"/compare/HEAD..."+commit.sha) {
          return Response.json({status:"behind",merge_base_commit:{sha:commit.sha}})
        }
      }
    }
    for (const {sha} of history) {
      if ([base+"/tarball/"+sha,"/example/ticker/archive/"+sha+".tar.gz","/example/ticker/tar.gz/"+sha].includes(pathname)) {
        const archive = execFileSync("git", ["-C","upstream","archive","--format=tar.gz","--prefix=ticker/",sha])
        log("archive "+sha)
        return new Response(archive, {headers:{"content-type":"application/gzip"}})
      }
    }
    return new Response("unexpected request", {status:404})
  },
})
await globalThis.Bun.write("listening","ready")
