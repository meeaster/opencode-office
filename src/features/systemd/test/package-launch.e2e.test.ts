import { expect, test } from "bun:test";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { lifecycleProject } from "../../../../test/e2e/lifecycle-project.fixture.ts";

// The emitted unit quotes each argument separately; decode the subset emitted by argument()
// without interpreting its shell script in the test runner.
function words(line: string) {
  return Array.from(line.matchAll(/"(?:\\.|[^"\\])*"/g), ([word]) => {
    const value: string = JSON.parse(word);

    return value.replaceAll("%%", "%");
  });
}

test("the installed unit keeps its installer identity and no-install policy across profile changes", async () => {
  using o = await lifecycleProject();
  const { dir, env, exe, home, bin } = o;
  env.OFFICE_SYSTEM_PLATFORM = "ubuntu-24.04-amd64";
  const record = env.OFFICE_MACHINE_RECORD;
  const unit = join(o.units, "office-studio-pkg-probe.observe.service");
  const configure = (name: string) => o.select([], {
    name, imports: 'import Probe from "./packages/local/probe/index.ts";',
    before: "yield* Probe({recipe:true});",
  });
  o.pkg("probe", `{
    settings: Schema.Struct({ recipe: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))) }),
    setup: ctx => Effect.gen(function* () {
      yield* mise.recipes.add(ctx, {
        name: "profile", setting: "recipe", description: "Profile", platforms: ["ubuntu-24.04-amd64"],
        bootstrap: "bootstrap.toml", ready: [${JSON.stringify(exe)}], env: { FROM_CLAIM: "visible" },
      });
      yield* systemd.userUnits.add(ctx, { id: "observe", render: facts => "[Service]\\n" + facts.launch("start.sh") + "\\n[Install]\\nWantedBy=default.target\\n" });
    })
  }`, 'import { mise } from "@office/core/mise-integration/handles"; import { systemd } from "@office/core/systemd/handles";', 'requires:["mise-integration","systemd"]');
  o.write("packages/local/probe/bootstrap.toml", "[bootstrap.packages]\n");
  o.write("packages/local/probe/start.sh", 'printf "%s\\n" "${FROM_CLAIM-none}:$MISE_AUTO_INSTALL/$MISE_NOT_FOUND_AUTO_INSTALL:$CODEX_HOME"');
  configure("studio");
  env.XDG_CONFIG_HOME = "";
  env.XDG_CACHE_HOME = "";
  o.consent();
  o.sync();
  o.cli(0, "up");
  const original = readFileSync(unit, "utf8");
  rmSync(join(home, "manager/office-studio-pkg-probe.observe.service"));
  env.XDG_CONFIG_HOME = join(home, ".config");
  env.XDG_CACHE_HOME = join(home, ".cache");
  o.cli(0, "up");
  expect(readFileSync(unit, "utf8")).toBe(original);

  const lines = readFileSync(unit, "utf8").split("\n");
  const exec = lines.find(line => line.startsWith("ExecStart="));

  if (!exec) {
    throw Error("unit has no command");
  }
  const argv = words(exec).map(word => word.replaceAll("$$", "$"));
  const manager: NodeJS.ProcessEnv = { HOME: home, PATH: bin, CODEX_HOME: "manager-profile" };

  for (const line of lines) {
    if (!line.startsWith("Environment=")) {
      continue;
    }
    const [assignment] = words(line);

    if (!assignment) {
      throw Error("missing environment assignment");
    }
    const at = assignment.indexOf("=");

    manager[assignment.slice(0, at)] = assignment.slice(at + 1);
  }

  const observe = () => {
    const result = Bun.spawnSync(argv, { env: manager, cwd: home });

    expect(result.exitCode, result.stderr.toString()).toBe(0);

    return result.stdout.toString().trim();
  };

  renameSync(record, record + ".saved");
  expect(observe()).toBe("none:0/0:manager-profile");
  o.write("office.ts", 'throw Error("broken owner");');
  expect(observe()).toBe("none:0/0:manager-profile");
  renameSync(record + ".saved", record);
  configure("studio");
  o.sync();
  expect(observe()).toBe("visible:0/0:manager-profile");
  o.write("office.ts", 'throw Error("broken owner");');
  expect(observe()).toBe("visible:0/0:manager-profile");
  configure("replacement");
  o.sync();
  expect(o.cli(0, "env", "host-service", "replacement")).toContain("FROM_CLAIM");
  expect(observe()).toBe("none:0/0:manager-profile");

  rmSync(join(dir, "office.ts"));
  o.write("../office.ts", 'throw Error("must not discover an ancestor");');
  const claim = JSON.parse(readFileSync(record, "utf8"));
  writeFileSync(record, JSON.stringify({ ...claim, office: { name: "studio", dir: o.root } }));
  const ancestor = Bun.spawnSync([exe, "--office", o.root, "env", "host-service", "studio"], { env, cwd: home });
  expect(ancestor.exitCode, ancestor.stderr.toString()).toBe(0);
  expect(ancestor.stdout.toString()).toContain("FROM_CLAIM");
  expect(observe()).toBe("none:0/0:manager-profile");
  const bare = o.invoke("env", "host-service");
  expect(bare.status).toBe(1);
  expect(bare.stdout).toBe("");
  expect(bare.stderr).toContain("env host-service <name>");
}, 30_000);
