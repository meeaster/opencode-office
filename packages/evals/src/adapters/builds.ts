import { Database } from "bun:sqlite";
import { readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  answeredBy,
  buildEnd,
  buildMethod,
  checksMethod,
  checkResult,
  checksRevision,
  loggedModels,
  notRun,
  sideModels,
  transcriptModels,
} from "../core/builds.ts";
import type { Answered, BuildChecks, BuildRecord, CheckResult } from "../core/builds.ts";
import { caseRevision, sha256 } from "../core/identity.ts";
import { object } from "../core/parse.ts";
import { providerOf } from "../core/quota.ts";
import type { BuildSpec, Case, TrialOutcome, Variant } from "../core/types.ts";
import {
  homeDir,
  openBuilder,
  openChecks,
  prepare,
  repoDir,
  requireImage,
  sweepContainers,
} from "./container.ts";
import type { Builder, Prepared, Route } from "./container.ts";
import { evalTemp } from "./lifecycle.ts";
import { capture, invoke, resolveLaunch } from "./opencode.ts";
import type { Launch } from "./opencode.ts";
import { within } from "./paths.ts";
import { execute } from "./process.ts";
import { evidence, leaks, safeJson } from "./redaction.ts";
import { installAnsweredHook } from "./answered.ts";
import type { Store } from "./store.ts";

export type BuildCase = Case & { build: BuildSpec };
export function isBuild(c: Case): c is BuildCase {
  return c.build !== undefined;
}
const simulated = "simulated";
// Only the inference host of each supported sign-in. A build never needs a login host.
const inference: Record<string, string> = {
  "claude-agent": "api.anthropic.com",
  openai: "chatgpt.com",
  "opencode-go": "opencode.ai",
};
export function providerRoute(provider: string): Route {
  if (provider === simulated) {
    const script = process.env.OFFICE_EVALS_SIMULATED_PROVIDER;
    if (!script) {
      throw Error("The simulated provider needs OFFICE_EVALS_SIMULATED_PROVIDER");
    }
    return { hosts: ["provider.test"], script: resolve(script), egress: false };
  }
  const host = inference[provider];
  if (!host) {
    throw Error(`Isolated builds do not support ${provider}`);
  }
  return {
    hosts: [host],
    script: join(import.meta.dir, "gateway.ts"),
    env: `EVALS_GATEWAY_HOSTS=${host}`,
    egress: true,
  };
}
const allow = [{ action: "*", resource: "*", effect: "allow" }];
/** The ordinary launch, adjusted for an unattended container. Part of the plan ID. */
export function buildLaunch(office: string, variant: Variant) {
  const provider = providerOf(variant.model);
  const e = variant.environment;
  if (e.kind !== "minimal" || e.mcps.length) {
    throw Error(`${variant.id}: an isolated build needs a minimal environment without MCP servers`);
  }
  if (provider === "claude-agent" && !/^claude-agent\/claude-[a-z]+-\d/.test(variant.model)) {
    throw Error(`${variant.id}: name a Claude version, not an alias, for a build`);
  }
  providerRoute(provider);
  const launch = resolveLaunch(office, variant.model, e);
  const name = variant.model.slice(provider.length + 1).split("#")[0];
  const providers =
    provider === simulated
      ? {
          [simulated]: {
            name: "Simulated",
            package: "@opencode/ai/providers/openai-compatible",
            settings: { baseURL: "http://provider.test:8080/v1", apiKey: "simulated" },
            models: {
              [name]: {
                name,
                variants: ["low", "medium", "high"].map((id) => ({ id })),
                limit: { context: 64_000, output: 8000 },
                cost: { input: 1, output: 1 },
              },
            },
          },
        }
      : launch.settings.providers;
  if (provider !== simulated && launch.settings.providers?.[provider]?.settings?.baseURL) {
    throw Error(`Isolated builds do not support a custom endpoint for ${provider}`);
  }
  const settings = {
    ...(providers ? { providers } : {}),
    permissions: allow,
    agents: { title: { disabled: true }, summary: { disabled: true } },
  };
  return { ...launch, settings } as Launch;
}

function archivePath(definitionDir: string, build: BuildSpec) {
  if (!build.dependencies) {
    return undefined;
  }
  const root = realpathSync(join(definitionDir, "dependencies"));
  const file = realpathSync(join(root, build.dependencies.archive));
  if (!within(root, file) || !statSync(file).isFile()) {
    throw Error("Expected a dependency archive inside dependencies/");
  }
  return file;
}
async function digest(file: string) {
  const hash = new Bun.CryptoHasher("sha256");
  for await (const chunk of Bun.file(file).stream()) {
    hash.update(chunk);
  }
  return hash.digest("hex");
}
export async function validateBuild(definitionDir: string, c: BuildCase) {
  await requireImage(c.build.image);
  const archive = archivePath(definitionDir, c.build);
  if (archive && (await digest(archive)) !== c.build.dependencies?.sha256) {
    throw Error(`${c.id}: the dependency archive changed`);
  }
  return archive;
}

function sessionTree(path: string) {
  const db = new Database(path, { readonly: true });
  try {
    const parse = (data: string): unknown => JSON.parse(data);
    const parts = Map.groupBy(
      db
        .query<{ message_id: string; type: string; data: string }, []>(
          "SELECT message_id,type,data FROM session_part ORDER BY ordinal",
        )
        .all(),
      (p) => p.message_id,
    );
    const messages = Map.groupBy(
      db
        .query<{ id: string; session_id: string; type: string; data: string }, []>(
          "SELECT id,session_id,type,data FROM session_message ORDER BY seq",
        )
        .all(),
      (m) => m.session_id,
    );
    const sessions = db
      .query<
        { id: string; parent: string | null; title: string; created: number; idle: number },
        []
      >(
        "SELECT id,parent_id parent,title,time_created created,time_idle idle FROM session_v2 ORDER BY parent_id IS NOT NULL,time_created,id",
      )
      .all();
    return sessions.map((s) => ({
      ...s,
      messages: (messages.get(s.id) ?? []).map((m) => ({
        id: m.id,
        type: m.type,
        data: parse(m.data),
        parts: (parts.get(m.id) ?? []).map((p) => ({ type: p.type, ...object(parse(p.data)) })),
      })),
    }));
  } finally {
    db.close();
  }
}

async function collect(builder: Builder, home: string, model: string) {
  await builder.stop();
  // The write-ahead log holds the last steps of a build that was cut off.
  for (const suffix of ["", "-wal", "-shm"]) {
    await builder.file(`${homeDir}/opencode.db${suffix}`, join(home, "opencode.db" + suffix));
  }
  const room = await builder.text(`cat ${homeDir}/codex-room`, 1_048_576);
  if (room) {
    writeFileSync(join(home, "codex-room"), room);
  }
  let answered: Answered;
  if (providerOf(model) === "claude-agent") {
    const responses = transcriptModels(
      await builder.text(
        `cd ${homeDir}/.claude/projects; find . -type f -name '*.jsonl' -exec grep -hF '"assistant"' {} +`,
      ),
    );
    const state = await builder.text(`cat ${homeDir}/.claude.json`, 8 * 1_048_576);
    answered = answeredBy(model, responses, "claude-transcript", sideModels(state, responses));
  } else {
    const log = loggedModels(await builder.text(`cat ${homeDir}/answered-models`, 8 * 1_048_576));
    answered = answeredBy(model, log.responses, "provider-response", log.auxiliary);
  }
  let sessions: string | null = null;
  try {
    sessions = safeJson({ sessions: sessionTree(join(home, "opencode.db")) }, 1);
  } catch {
    // The build stopped before it created a session.
  }
  return { answered, sessions };
}

/** Owns the per-case images for one invocation. */
export function buildRunner(office: string, signal?: AbortSignal) {
  const images = new Map<string, Promise<Prepared>>();
  async function prepared(definitionDir: string, c: BuildCase) {
    const key = JSON.stringify([c.workspace, c.build.image, c.build.dependencies]);
    let image = images.get(key);
    if (!image) {
      image = (async () => {
        await sweepContainers();
        const archive = await validateBuild(definitionDir, c);
        const [{ repo, ref }] = c.workspace;
        return prepare(resolve(office, "repos", repo), ref, c.build, archive);
      })();
      images.set(key, image);
    }
    return image;
  }
  return {
    async build(
      definitionDir: string,
      c: BuildCase,
      variant: Variant,
      launch: Launch,
      key: string,
      storage: Store,
      onQuota: (model: string) => void,
      onRate: (model: string) => void,
      observe?: Parameters<typeof invoke>[6],
    ): Promise<{ outcome: TrialOutcome; build: BuildRecord }> {
      const source = await prepared(definitionDir, c);
      signal?.throwIfAborted();
      const createdAt = Date.now();
      const { limits } = c.build;
      const provider = providerOf(variant.model);
      const route = providerRoute(provider);
      const builder = await openBuilder(source, limits, route);
      let cleanup: BuildRecord["cleanup"] = "failed";
      let evidenceFiles: Awaited<ReturnType<typeof collect>> | undefined;
      let result: Awaited<ReturnType<typeof invoke>>;
      let changed: Awaited<ReturnType<Builder["patch"]>>;
      try {
        result = await invoke(
          office,
          evalTemp,
          variant,
          c.prompt,
          limits.timeoutSeconds,
          onQuota,
          observe,
          onRate,
          signal,
          launch,
          {
            cwd: repoDir,
            // Leave time for a slow start and the last request.
            shortLivedMs: (limits.timeoutSeconds + 300) * 1000,
            async enter(home, env) {
              if (provider === "claude-agent") {
                const host = await execute(launch.command, ["--version"], home, process.env, 30);
                if (!host.stdout.includes(source.opencode)) {
                  throw Error(
                    `Claude sign-in needs the same OpenCode here and in the build image (${source.opencode})`,
                  );
                }
              } else {
                installAnsweredHook(join(home, "config/opencode"), provider);
              }
              const settings = join(home, "config/opencode/opencode.json");
              writeFileSync(settings, readFileSync(settings, "utf8").replaceAll(home, homeDir));
              await builder.load(home);
              const inside = Object.fromEntries(
                Object.entries(env).flatMap(([name, value]) =>
                  value?.startsWith(home) ? [[name, value.replace(home, homeDir)]] : [],
                ),
              );
              return (args) =>
                builder.command(
                  {
                    ...inside,
                    ...(env.OPENCODE_DISABLE_PROJECT_CONFIG
                      ? { OPENCODE_DISABLE_PROJECT_CONFIG: "1" }
                      : {}),
                    OPENCODE_DISABLE_AUTOUPDATE: "1",
                    OPENCODE_DISABLE_MODELS_FETCH: "1",
                    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
                  },
                  ["opencode", ...args],
                );
            },
            async leave(home) {
              evidenceFiles = await collect(builder, home, variant.model);
            },
          },
        );
        changed = await builder.patch();
      } finally {
        cleanup = await builder.dispose();
      }
      const patch = ((): BuildRecord["patch"] => {
        if (changed.status !== "saved") {
          return changed;
        }
        const { body, status, ...size } = changed;
        if (leaks(body.toString("latin1"))) {
          return { status: "unavailable", reason: "contains_credential" };
        }
        return {
          status,
          path: storage.buildArtifact(key, createdAt, "patch", body),
          sha256: new Bun.CryptoHasher("sha256").update(body).digest("hex"),
          bytes: body.length,
          ...size,
        };
      })();
      const outcome = capture(result, (body) => storage.artifact(key, "output", body));
      if (outcome.status === "completed" && patch.status === "saved") {
        outcome.diffPath = patch.path;
      }
      const build: BuildRecord = {
        method: buildMethod,
        trialKey: key,
        createdAt,
        end: buildEnd(outcome),
        wallMs: outcome.wallMs,
        model: evidenceFiles?.answered ?? answeredBy(variant.model, [], "provider-response"),
        patch,
        sessionsPath: evidenceFiles?.sessions
          ? storage.buildArtifact(key, createdAt, "sessions.json", evidenceFiles.sessions)
          : null,
        outputPath:
          outcome.status === "completed"
            ? outcome.outputPath
            : (outcome.status === "timed_out" && outcome.partialOutputPath) || null,
        metrics: outcome.metrics ?? null,
        inputs: {
          caseRevision: caseRevision(c),
          promptSha256: sha256(c.prompt),
          commit: c.workspace[0].ref,
          tree: source.tree,
          image: c.build.image,
          dependenciesSha256: c.build.dependencies?.sha256 ?? null,
          opencode: source.opencode,
        },
        network: provider === simulated ? [] : route.hosts,
        cleanup,
      };
      storage.saveBuild(build);
      return { outcome, build };
    },

    /** Without a patch this checks the starting point, which is only useful as a control. */
    async check(
      definitionDir: string,
      c: BuildCase,
      patch: Uint8Array<ArrayBuffer> | null,
    ): Promise<Pick<BuildChecks, "apply" | "checks" | "cleanup">> {
      const { build } = c;
      const none = (reason: NonNullable<CheckResult["reason"]>) =>
        build.checks.map((d) => notRun(d, reason));
      const dir = join(definitionDir, "checks", c.id);
      const source = await prepared(definitionDir, c);
      const opened = await openChecks(source, build.limits, dir, patch);
      if (opened.invalid !== undefined) {
        const output = evidence(opened.invalid);
        const checks = none("patch_invalid").map((r) => ({ ...r, output }));
        return {
          apply: "invalid",
          checks,
          cleanup: await opened.dispose(),
        };
      }
      const checks: Array<CheckResult> = [];
      let cleanup: BuildChecks["cleanup"] = "failed";
      try {
        for (const definition of build.checks) {
          if (signal?.aborted) {
            checks.push(notRun(definition, "interrupted"));
            continue;
          }
          try {
            const box = await opened.create(definition.command);
            try {
              let size = 0;
              const result = await execute(
                "docker",
                ["start", "--attach", box.id],
                evalTemp,
                process.env,
                definition.timeoutSeconds,
                signal,
                "",
                (_, chunk) => (size += chunk.length) > 16 * 1_048_576,
              );
              const report = result.timedOut || signal?.aborted ? null : await box.report();
              checks.push(
                signal?.aborted
                  ? notRun(definition, "interrupted")
                  : checkResult(definition, {
                      ...result,
                      report,
                      output: evidence(`${result.stdout}\n${result.stderr}`.trim()).slice(-4096),
                    }),
              );
            } finally {
              await box.stop();
            }
          } catch {
            checks.push(notRun(definition, signal?.aborted ? "interrupted" : "runner_error"));
          }
        }
      } finally {
        cleanup = await opened.dispose();
      }
      return { apply: patch ? "applied" : "unmodified", checks, cleanup };
    },

    /** Check a saved build, recording why when there is nothing to check. */
    async checkSaved(definitionDir: string, c: BuildCase, build: BuildRecord, storage: Store) {
      const base = {
        method: checksMethod,
        trialKey: build.trialKey,
        createdAt: Date.now(),
        buildCreatedAt: build.createdAt,
        patchSha256: build.patch.status === "saved" ? build.patch.sha256 : null,
        checksRevision: checksRevision(c.build),
      } as const;
      let result: Awaited<ReturnType<typeof this.check>>;
      if (build.patch.status !== "saved") {
        result = {
          apply: "no_patch",
          checks: c.build.checks.map((d) => notRun(d, "no_patch")),
          cleanup: "removed",
        };
      } else {
        try {
          const body = readFileSync(storage.path(build.patch.path));
          if (new Bun.CryptoHasher("sha256").update(body).digest("hex") !== build.patch.sha256) {
            throw Error("Saved patch changed");
          }
          result = await this.check(definitionDir, c, body);
        } catch {
          result = {
            apply: "not_checked",
            checks: c.build.checks.map((d) =>
              notRun(d, signal?.aborted ? "interrupted" : "runner_error"),
            ),
            cleanup: "failed",
          };
        }
      }
      const record: BuildChecks = { ...base, ...result };
      storage.saveBuildChecks(record);
      return record;
    },

    async [Symbol.asyncDispose]() {
      for (const image of images.values()) {
        const ready = await image.catch(() => undefined);
        await ready?.dispose();
      }
    },
  };
}
export type BuildRunner = ReturnType<typeof buildRunner>;
