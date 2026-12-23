// A small synthetic office with one feature to build, for the offline container path.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { startFixture } from "./cli.fixture.ts";

const source: Record<string, string> = {
  "greet.ts": `export function greet(name: string, _args: string[]) {
  return "Hello, " + name;
}
if (import.meta.main) console.log(greet(process.argv[2], process.argv.slice(3)));
`,
  ".gitignore": "node_modules\n",
  // git archive would drop this file, so its presence proves the export is complete.
  ".gitattributes": "notes.md export-ignore\n",
  "notes.md": "Greets people.\n",
};
const check = `import { expect, test } from "bun:test";
const run = (...args: string[]) =>
  Bun.spawnSync(["bun", process.env.EVAL_REPO + "/greet.ts", ...args]).stdout.toString();
test("shouts", () => expect(run("Ann", "--shout")).toBe("HELLO, ANN\\n"));
test("stays quiet", () => expect(run("Ann")).toBe("Hello, Ann\\n"));
`;
/**
 * Docker as it behaves on a bad day. FAULT names one failure and the calls it hits, counted from 1:
 * `never-starts 2,3`, `loses-connection 1`, `cannot-stop` or `cannot-copy-sessions`.
 */
const faulty = (docker: string, count: string) => `#!/bin/sh
hit() {
  n=$(( $(cat '${count}' 2>/dev/null || echo 0) + 1 )); echo $n > '${count}'
  case ",\${FAULT#* }," in *",$n,"*) return 0 ;; *) return 1 ;; esac
}
case "$FAULT|$1 $2" in
  "never-starts "*"|start --attach") if hit; then echo "Error response from daemon: TypeError" >&2; exit 1; fi ;;
  "loses-connection "*"|start --attach") if hit; then '${docker}' "$@"; exit 1; fi ;;
  "cannot-stop|restart "*) echo "Error response from daemon: injected" >&2; exit 1 ;;
  "cannot-copy-sessions|cp "*opencode.db*) exit 1 ;;
esac
exec '${docker}' "$@"
`;
const report = `--reporter=junit --reporter-outfile="$EVAL_REPORT"`;

export function buildOffice(root: string, image: string) {
  const write = (path: string, body: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), body);
  };
  const git = (...args: Array<string>) =>
    execFileSync("git", args, { cwd: join(root, "repos/greeter"), encoding: "utf8" }).trim();
  for (const [name, body] of Object.entries(source)) {
    write("repos/greeter/" + name, body);
  }
  git("init", "-q", "-b", "main");
  const commit = (message: string) => {
    git("add", "-A");
    git("-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "-qm", message);
    return git("rev-parse", "HEAD");
  };
  write("repos/greeter/AGENTS.md", "Repository guidance sentinel.\n");
  write(
    "repos/greeter/.opencode/skills/greeter/SKILL.md",
    "---\nname: greeter\ndescription: Greeter skill sentinel.\n---\nGreet.\n",
  );
  write(
    "repos/greeter/opencode.json",
    JSON.stringify({
      agents: {
        orchestrator: {
          permissions: [
            { action: "edit", resource: "*", effect: "allow" },
            { action: "webfetch", resource: "*", effect: "allow" },
          ],
        },
        builder: {
          model: "simulated/lead#medium",
          permissions: [
            { action: "subagent", resource: "*", effect: "allow" },
            { action: "edit", resource: "*", effect: "deny" },
          ],
        },
      },
    }),
  );
  const ref = commit("Private history");
  write("repos/greeter/solution.ts", "export const answer = true;\n");
  commit("The real solution");

  const deps = mkdtempSync(join(root, "deps-"));
  mkdirSync(join(deps, "node_modules/marker"), { recursive: true });
  writeFileSync(join(deps, "node_modules/marker/index.js"), "export default 1;\n");
  const experiment = "evals/definitions/greeter";
  mkdirSync(join(root, experiment, "dependencies"), { recursive: true });
  const archive = join(root, experiment, "dependencies/greeter.tar");
  execFileSync("tar", ["--mtime=@1", "-cf", archive, "-C", deps, "node_modules"]);
  const build = {
    image,
    dependencies: {
      archive: "greeter.tar",
      sha256: new Bun.CryptoHasher("sha256").update(readFileSync(archive)).digest("hex"),
    },
    limits: { timeoutSeconds: 90, memoryMiB: 2048, cpus: 2 },
    checks: [
      {
        id: "shouts",
        behavior: "--shout prints upper case and the default is unchanged",
        essential: true,
        tests: 2,
        command: `bun test ${report} ./shout.test.ts`,
      },
      {
        id: "empty",
        behavior: "A check that matches no tests",
        essential: false,
        tests: 1,
        command: `bun test ${report} -t nothing-matches ./shout.test.ts; exit 0`,
      },
      {
        // Native modules such as OpenCode's file watcher need it, and fail quietly without it.
        id: "libraries",
        behavior: "libstdc++ is available",
        essential: false,
        tests: 1,
        command: `bun -e 'require("bun:ffi").dlopen("libstdc++.so.6", { __cxa_demangle: { args: [], returns: "ptr" } }); console.log("libstdc++ loads")' && echo '<testsuites><testcase name="loads"/></testsuites>' > "$EVAL_REPORT"`,
      },
    ],
  };
  const cases = {
    greeting: build,
    short: { ...build, limits: { ...build.limits, timeoutSeconds: 15 } },
  };
  for (const [id, value] of Object.entries(cases)) {
    write(`${experiment}/checks/${id}/shout.test.ts`, check);
    write(
      `${experiment}/cases/${id}.yaml`,
      JSON.stringify({
        id,
        prompt: "Add a --shout flag to greet.ts that prints the greeting in upper case.",
        workspace: [{ repo: "greeter", ref }],
        build: value,
      }),
    );
  }
  mkdirSync(join(root, "home"));
  const cli = join(import.meta.dir, "../src/cli.ts");
  const env = {
    PATH: process.env.PATH,
    DOCKER_HOST: process.env.DOCKER_HOST,
    HOME: join(root, "home"),
    OFFICE_DIR: root,
    OFFICE_EVALS_SIMULATED_PROVIDER: join(import.meta.dir, "build-provider.fixture.mjs"),
  };
  /** The environment of a command that meets this fault, with its calls counted afresh. */
  const failing = (fault?: string) => {
    if (!fault) {
      return env;
    }
    const bin = mkdtempSync(join(root, "bin-"));
    writeFileSync(join(bin, "docker"), faulty(Bun.which("docker") ?? "", join(bin, "count")), {
      mode: 0o755,
    });
    return { ...env, PATH: `${bin}:${env.PATH}`, FAULT: fault };
  };
  const command = (...args: Array<string>) => [
    "bun",
    "--no-install",
    "--no-env-file",
    "--config=/dev/null",
    cli,
    ...args,
  ];
  return {
    root,
    ref,
    write,
    experiment,
    env,
    cli(...args: Array<string>) {
      return this.cliWith({}, ...args);
    },
    async cliWith(change: { fault?: string; path?: string }, ...args: Array<string>) {
      const own = failing(change.fault);
      const child = Bun.spawn(command(...args), {
        cwd: root,
        env: change.path ? { ...own, PATH: `${change.path}:${own.PATH}` } : own,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      return { stdout, stderr, code };
    },
    /** A question about the named builders, answered by the named scripted judges. */
    ask(variants: Array<string>, judges: Array<string>, caseId = "greeting") {
      write(
        "evals/panels/judges.yaml",
        JSON.stringify({
          id: "judges",
          judges: judges.map((name) => ({ id: name, model: `simulated/${name}#medium` })),
        }),
      );
      write(
        "evals/questions/builders.md",
        `---\n${JSON.stringify({
          id: "builders",
          title: "What is each model like as a builder?",
          area: "building",
          purpose: "learn",
          decision: "Choose who builds what",
          selector: { eval: "greeter", cases: [caseId], variants, panel: "judges" },
          compare: { by: "model" },
          ruleVersion: 1,
          measures: ["total_cost"],
          settle: { minCases: 1, minReps: 2, profile: true },
        })}\n---\n`,
      );
    },
    spawn: (...args: Array<string>) =>
      Bun.spawn(command(...args), { cwd: root, env, stdout: "ignore", stderr: "ignore" }),
    /** Setups whose model name selects what the scripted provider does. */
    setups(scenarios: string) {
      for (const scenario of scenarios.split(",")) {
        write(
          `evals/variants/${scenario}.yaml`,
          JSON.stringify({
            id: scenario,
            model: `simulated/${scenario}#medium`,
            builder: scenario.startsWith("lead") ? "simulated/worker#low" : undefined,
            environment: {
              kind: "minimal",
              skills: [],
              instructions: [],
              mcps: [],
              projectConfig: "inherit",
            },
          }),
        );
      }
    },
    /** Scripted builds in one run. */
    start(scenarios: string, caseId = "greeting", fault?: string) {
      this.setups(scenarios);
      return startFixture(
        command(
          ..."run greeter --bootstrap-usd 1 --budget 5".split(" "),
          "--case",
          caseId,
          "--variants",
          scenarios,
        ),
        { cwd: root, env: failing(fault), stderr: "pipe" },
      );
    },
  };
}
