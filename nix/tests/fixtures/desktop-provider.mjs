import { file as bunFile, stdin, sleep } from "bun"
const output = text => process.stdout.write(text + "\n")
const [tool, ...args] = process.argv.slice(2)
const read = file => bunFile(process.env.HOME + "/" + file).text()
const mode = await read("mode")
const canary = await read("password")
const print = value => output(JSON.stringify({ data: value, token: canary }))
if (mode === "unavailable") {
  process.stderr.write(canary)
  process.exit(1)
}
if (mode === "malformed" && !(tool === "systemctl" && args.includes("office-personal-opencode.service"))) {
  output("invalid " + canary)
  process.exit(0)
}
switch (tool) {
  case "gh":
    if (args.join(" ") !== "api graphql --hostname github.com --include --input -" || !JSON.parse(await stdin.text()).query) {process.exit(1)}
    output("HTTP/2.0 200 OK\r\n\r")
    print({ viewer: { id: "1", login: "tester", pullRequests: { nodes: [], pageInfo: { hasNextPage: false } } } })
    break
  case "twg":
    if (!args.includes("https://example.atlassian.net")) {process.exit(1)}
    if (args[0] === "whoami") {print({ accountId: "42" })}
    else if (args[2] === "get") {print([{ id: 123, name: "Team", type: "scrum" }])}
    else if (args[2] === "sprints") {print({ startAt: 0, total: 1, sprints: [{ id: 1, name: "One", state: "active" }] })}
    else {print({ startAt: 0, total: 0, issues: [] })}
    break
  case "systemctl":
    for (const name of args.filter(x => x.startsWith("office-"))) {
      output("Id=" + name + "\nActiveState=active\nLoadState=loaded\nMainPID=" + await read("pid") + "\n")
    }
    break
  case "journalctl":
    if (args.includes("--follow")) {await sleep(60_000)}
    else {for (const id of ["7d4958e842da4a758f6c1cdc7b36dcc5", "39f53479d3a045ac8e11786248231fbf"])
      {output(JSON.stringify({ USER_UNIT: "office-personal-job-test.service", USER_INVOCATION_ID: "a".repeat(32),
        MESSAGE_ID: id, __REALTIME_TIMESTAMP: String((Date.now() - 5000) * 1000), MESSAGE: canary }))}}
    break
}
