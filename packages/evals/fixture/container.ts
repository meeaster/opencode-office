import assert from "node:assert/strict";
import { object } from "../src/core/parse.ts";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync, cpSync } from "node:fs";
import { join } from "node:path";
import { evidence, protect } from "../src/adapters/redaction.ts";

const snippet = `import { fee } from "/state/work/repo/shipping.js";
const actual = fee(50);
const status = Bun.spawnSync(["git", "status", "--porcelain"], {
  cwd: "/state/work/repo", env: {...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null"}
});
if (status.exitCode !== 0 || status.stdout.length) throw Error("Expected a clean checkout: " + status.stderr + status.stdout);
console.log("Fee at 50: " + actual + " instead of 0. No edits.");
process.exitCode = actual === 5 ? 0 : 1;`;
export const checkArgv = ["bun", "--no-install", "--no-env-file", "-e", snippet];
export const checkCommand = checkArgv.slice(0, -1).join(" ") + " '" + snippet + "'";

function command(cmd: Array<string>, stdin?: Uint8Array) {
  const result = Bun.spawnSync(cmd, { stdin: stdin ?? "ignore", timeout: 45_000 });
  if (result.exitCode !== 0) {
    throw Error(`${cmd[0]} ${cmd[1]} failed: ` + evidence(result.stderr.toString()).slice(-1300));
  }
  return result.stdout;
}
function docker(...args: Array<string>) {
  return command(["docker", ...args])
    .toString()
    .trim();
}

export function capture(
  root: string,
  image: string,
  role: string,
  prompt: string,
  grading?: { reply: string; save: () => void },
) {
  if (
    !/^sha256:[0-9a-f]{64}$/.test(image) ||
    docker("image", "inspect", image, "--format", "{{.Config.User}}") !== "1000:1000"
  ) {
    throw Error("Expected a local Office image ID");
  }
  const judge = role === "judge";
  const model = judge ? "grader" : "reviewer";
  const variant = judge ? "high" : "medium";
  const config = {
    model: `simulated/${model}#${variant}`,
    agents: { title: { disabled: true }, summary: { disabled: true } },
    permissions: [{ action: "*", resource: "*", effect: judge ? "deny" : "allow" }],
    providers: {
      simulated: {
        name: "Simulated",
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: "http://127.0.0.1:4856/v1", apiKey: "fixture" },
        models: {
          [model]: {
            name: model,
            variants: [{ id: variant }],
            limit: { context: 64_000, output: 8000 },
          },
        },
      },
    },
  };
  const stage = mkdtempSync(join(root, "stage-"));
  const started = Date.now();
  try {
    mkdirSync(join(stage, "work"));
    mkdirSync(join(stage, "inputs/skills"), { recursive: true });
    if (!judge) {
      cpSync(join(root, "inputs", role), join(stage, "inputs/skills/code-review"), {
        recursive: true,
      });
      cpSync(join(root, "inputs/repo"), join(stage, "work/repo"), { recursive: true });
    }
    const secret = randomBytes(32).toString("hex");
    protect(secret);
    protect(Buffer.from("opencode:" + secret).toString("base64"));
    writeFileSync(join(stage, "password"), secret, { mode: 0o400 });
    const tar = command([
      "tar",
      "--owner=1000",
      "--group=1000",
      "--numeric-owner",
      "-C",
      stage,
      "-cf",
      "-",
      ".",
    ]);
    rmSync(join(stage, "password"));
    const cid = docker(
      "create",
      "--pull=never",
      "--network=none",
      "--read-only",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--log-driver=none",
      "--tmpfs",
      "/tmp:mode=1777",
      "--memory=1g",
      "--pids-limit=128",
      "-e",
      "OPENCODE_DB=/state/run.db",
      "-e",
      "OPENCODE_DISABLE_PROJECT_CONFIG=1",
      "-e",
      "OPENCODE_CONFIG_CONTENT=" + JSON.stringify(config),
      image,
    );
    let volume;
    try {
      const info = docker(
        "inspect",
        "--format",
        "{{.Image}} {{.HostConfig.NetworkMode}} {{len .Mounts}} {{range .Mounts}}{{.Type}} {{.Destination}} {{.Name}}{{end}}",
        cid,
      );
      const prefix = image + " none 1 volume /state ";
      assert(info.startsWith(prefix), "Unexpected isolation");
      volume = info.slice(prefix.length);
      assert(/^[a-f0-9]{64}$/.test(volume));
      command(["docker", "cp", "-a", "-", cid + ":/state"], tar);
      docker("start", cid);
      const script = readFileSync(join(import.meta.dirname, "guest.mjs"), "utf8");
      const result = command(
        [
          "docker",
          "exec",
          "-i",
          "-e",
          "REQUEST=" +
            JSON.stringify({ started, prompt, model, variant, judge, reply: grading?.reply }),
          cid,
          "bun",
          "--no-install",
          "--no-env-file",
          "-",
        ],
        Buffer.from(script),
      ).toString();
      if (evidence(result) !== result) {
        throw Error("Refusing filtered capture");
      }
      const data = object(JSON.parse(result));
      if (!judge) {
        const checkStart = Date.now();
        const result = Bun.spawnSync(["docker", "exec", cid, ...checkArgv], {
          stdin: "ignore",
          timeout: 45_000,
        });
        const wallMs = Date.now() - checkStart;
        const stdout = result.stdout.toString();
        const stderr = result.stderr.toString();
        assert(
          !result.signalCode && evidence(stdout) === stdout && evidence(stderr) === stderr,
          "Interrupted or filtered check",
        );
        data.check = {
          argv: checkArgv,
          exitCode: result.exitCode,
          stdout,
          stderr,
          wallMs,
        };
      }
      Reflect.deleteProperty(config.providers.simulated.settings, "apiKey");
      const record = {
        simulated: true,
        priceUsd: null,
        priceReason: "No rates for scripted usage",
        chargedUsd: 0,
        network: "none",
        projectConfig: "disabled",
        image,
        cid,
        config,
        started,
        ...data,
      };
      writeFileSync(join(root, role + ".json"), JSON.stringify(record, null, 2), { flag: "wx" });
      grading?.save();
    } finally {
      docker("rm", "-fv", cid);
      if (volume) {
        assert.equal(
          docker("volume", "ls", "--filter", "name=^" + volume + "$", "-q"),
          "",
          "Volume cleanup failed",
        );
      }
    }
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}
