import { Database } from "bun:sqlite";
import { mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  answeredBy,
  checkRoles,
  buildEnd,
  buildMethod,
  cacheLifetimes,
  checksMethod,
  checkResult,
  checksRevision,
  loggedModels,
  notRun,
  sideModels,
  transcriptModels,
} from "../core/builds.ts";
import type { BuildChecks, BuildRecord, CheckResult, RoleSession } from "../core/builds.ts";
import { guidance } from "./resources.ts";
import type { Resources } from "./resources.ts";
import { caseRevision, sha256 } from "../core/identity.ts";
import { judgeProof, proofSides, runSeconds, savedOutput, showed } from "../core/lens-proof.ts";
import type { ProofRun, ReproductionFile } from "../core/lens-proof.ts";
import { plainPath } from "../core/lens-reply.ts";
import type { Shows } from "../core/lens-reply.ts";
import { reviewDir } from "../core/lens-sessions.ts";
import type { Proof } from "../core/lens-sessions.ts";
import { usage } from "./session-db.ts";
import { pricingContext } from "./pricing.ts";
import { claudeSession } from "./answered.ts";
import { summarizeSessionTree, withCacheLifetimes } from "../core/metrics.ts";
import type { CacheLifetimes } from "../core/metrics.ts";
import { object } from "../core/parse.ts";
import { checkMentions } from "../core/patch.ts";
import { providerOf } from "../core/quota.ts";
import type { Answered, BuildSpec, Case, Judge, TrialOutcome, Variant } from "../core/types.ts";
import {
  imageVersions,
  openBuilder,
  openChecks,
  prepare,
  prepareReview,
  reviewTemplate,
  repoDir,
  requireImage,
  separateCommands,
  sessionHome,
  sweepContainers,
  versionIn,
} from "./container.ts";
import type { Agent, Builder, CheckBox, Checkout, Prepared, Route, Versions } from "./container.ts";
import { evalTemp, temporaryRoot } from "./lifecycle.ts";
import { capture, containerSignIn, invoke, resolveLaunch } from "./opencode.ts";
import type { Launch, Remote } from "./opencode.ts";
import { within } from "./paths.ts";
import { execute } from "./process.ts";
import { evidence, leaks, safeJson, redact } from "./redaction.ts";
import type { Store } from "./store.ts";
import { checksDigest } from "./workspace.ts";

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
export function providerRoute(provider: string, builder?: string): Route {
  if (builder && builder !== provider) {
    if ([provider, builder].includes(simulated)) {
      throw Error("Cannot mix simulated and real providers");
    }
    const route = providerRoute(provider);
    const hosts = [...route.hosts, ...providerRoute(builder).hosts];
    return { ...route, hosts, env: `EVALS_GATEWAY_HOSTS=${hosts.join(",")}` };
  }
  if (provider === simulated) {
    const script = process.env.OFFICE_EVALS_SIMULATED_PROVIDER;
    if (!script) {
      throw Error("The simulated provider needs OFFICE_EVALS_SIMULATED_PROVIDER");
    }
    return { hosts: ["provider.test"], script: resolve(script), egress: false };
  }
  const host = inference[provider];
  if (!Object.hasOwn(inference, provider) || !host) {
    throw Error(`Isolated builds do not support ${provider}`);
  }
  return {
    hosts: [host],
    script: join(import.meta.dir, "gateway.ts"),
    env: `EVALS_GATEWAY_HOSTS=${host}`,
    egress: true,
  };
}
// Leave time for a slow start and the last request.
const signInMs = (seconds: number) => (seconds + 300) * 1000;
/** Refuse work whose sign-in can't enter a container, before anything starts or is spent. */
export function requireSignIn(model: string, seconds: number) {
  const provider = providerOf(model);
  if (provider !== simulated) {
    containerSignIn(provider, signInMs(seconds));
  }
}
const installed = async (program: string) =>
  versionIn((await execute(program, ["--version"], evalTemp, process.env, 30)).stdout);
/**
 * A Claude alias means what the installed Claude Code says it means, so work in another version
 * would describe models and tools that the owner doesn't use.
 */
async function requireVersions(image: Versions, command: string, model: string) {
  const [opencode, claude] = await Promise.all([
    installed(command),
    installed(process.env.OPENCODE_CLAUDE_PATH || "claude"),
  ]);
  // Work that doesn't use Claude Code can do without it, but not with another version.
  const needed = providerOf(model) === "claude-agent" || (image.claude && claude);
  const differences = [
    ["OpenCode", image.opencode, opencode] as const,
    ...(needed ? [["Claude Code", image.claude, claude] as const] : []),
  ].flatMap(([name, inside, outside]) =>
    inside && inside === outside
      ? []
      : [`${name} is ${inside ?? "missing"} in the build image and ${outside ?? "missing"} here`],
  );
  if (differences.length) {
    throw Error(
      `${differences.join("; ")}. Rebuild the image with this machine's versions and put its ID in the case.`,
    );
  }
}
/** Refuse an image with other versions in the preview. The simulated provider is checked later. */
export async function requireImageVersions(image: string, launch: Launch, model: string) {
  if (providerOf(model) !== simulated) {
    await requireVersions(await imageVersions(image), launch.command, model);
  }
}
const deny = (action: string) => ({ action, resource: "*", effect: "deny" });
const allow = (action: string, resource = "*") => ({ action, resource, effect: "allow" });
// The real solution may be public, so no web tools. The later rules win.
const permissions = [
  { action: "*", resource: "*", effect: "allow" },
  { action: "websearch", resource: "*", effect: "deny" },
  { action: "webfetch", resource: "*", effect: "deny" },
];
/** The ordinary launch, adjusted for an unattended container. Part of the plan ID. */
export function buildLaunch(office: string, variant: Variant) {
  const provider = providerOf(variant.model);
  const e = variant.environment;
  if (e.kind !== "minimal" || e.mcps.length) {
    throw Error(`${variant.id}: an isolated build needs a minimal environment without MCP servers`);
  }
  providerRoute(provider, variant.builder && providerOf(variant.builder));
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
  if (variant.builder) {
    // providerRoute already checks both inference hosts and forbids mixing simulations.
    if (!["openai", "claude-agent", simulated].includes(provider)) {
      throw Error("Orchestration requires an OpenAI or Claude Agent lead");
    }
    const worker = buildLaunch(office, { id: variant.id, model: variant.builder, environment: e });
    const combined: NonNullable<Launch["settings"]["providers"]> = { ...launch.settings.providers };
    if (provider === simulated) {
      Object.assign(combined, providers);
    }
    for (const [key, item] of Object.entries(worker.settings.providers ?? {})) {
      combined[key] = { ...item, models: { ...combined[key]?.models, ...item.models } };
    }

    const settings = {
      providers: combined,
      websearch: false,
      experimental: { codemode_agents: false, subagent_depth: 1 },
      permissions,
      agents: {
        title: { disabled: true },
        summary: { disabled: true },
        orchestrator: {
          disabled: false,
          mode: "primary",
          permissions: [
            ...permissions,
            deny("edit"),
            deny("write"),
            deny("patch"),
            deny("subagent"),
            allow("subagent", "builder"),
          ],
        },
        builder: {
          disabled: false,
          mode: "subagent",
          description: "Implement the requested changes.",
          model: variant.builder,
          permissions: [...permissions, deny("subagent")],
        },
      },
    };
    return { ...launch, settings } as Launch;
  }
  const settings = {
    ...(providers ? { providers } : {}),
    permissions,
    websearch: false,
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

function sessionTree(path: string, roles = false) {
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
        {
          id: string;
          agent: string;
          parent: string | null;
          title: string;
          created: number;
          idle: number;
        },
        []
      >(
        `SELECT id,${roles ? "agent," : ""}parent_id parent,title,time_created created,time_idle idle FROM session_v2 ORDER BY parent_id IS NOT NULL,time_created,id`,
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

async function collectRoles(agent: Agent, home: string, model: string, worker: string) {
  const tree = sessionTree(join(home, "opencode.db"), true);
  const log = await agent.text(`cat ${sessionHome}/answered-models`, 8 * 1_048_576);
  const shell = await agent.text(`cat ${sessionHome}/shell-checks`);
  const { pricing, subscriptions } = pricingContext();

  const sessions: Array<
    RoleSession & { rows: Array<ReturnType<typeof usage>>; transcript: string }
  > = [];
  for (const s of tree) {
    const requested = s.parent ? worker : model;
    const claude = providerOf(requested) === "claude-agent";
    const id = claude ? claudeSession(home, s.id) : undefined;
    const transcript =
      typeof id === "string" && /^[a-f0-9-]+$/i.test(id)
        ? await agent.text(
            `cd ${sessionHome}/.claude/projects; find . -type f -name '${id}.jsonl' -exec grep -hF '"assistant"' {} +`,
          )
        : "";

    const rows = s.messages
      .values()
      .filter((m) => m.type === "assistant")
      .map((m) => {
        const tools = m.parts
          .values()
          .filter((p) => p.type === "tool")
          .map((p) => object(object(p).state).status)
          .toArray();
        return usage(
          s.id,
          JSON.stringify(m.data),
          tools.filter((t) => t === "completed" || t === "error").length,
          tools.filter((t) => t === "error").length,
        );
      })
      .toArray();
    sessions.push({
      id: s.id,
      parent: s.parent,
      agent: s.agent,
      models: rows.map((r) => r.model ?? ""),
      rows,
      transcript,
      responses: claude ? transcriptModels(transcript) : loggedModels(log, s.id).responses,
    });
  }
  const { answered, builder, violation, shellChanges } = checkRoles(model, worker, sessions, shell);
  const parent = sessions.filter((s) => !s.parent);
  const children = sessions.filter((s) => s.parent);
  const cache = new Map([
    [model, cacheLifetimes(parent.map((s) => s.transcript).join("\n"))],
    [worker, cacheLifetimes(children.map((s) => s.transcript).join("\n"))],
  ]);
  function summary(group: typeof sessions) {
    return withCacheLifetimes(
      summarizeSessionTree(
        group.flatMap((s) => s.rows),
        pricing,
        subscriptions,
      ),
      cache,
    );
  }
  return {
    answered,
    roles: {
      builder,
      violation,
      shellChanges: shellChanges.map((change) => ({
        command: redact(change.command),
        paths: change.paths.map((path) => redact(path)),
      })),
      usage: { orchestrator: summary(parent), builder: summary(children) },
    },
    sessions: safeJson({ sessions: tree }, 1),
    cache,
  };
}

async function collect(builder: Agent, home: string, model: string, worker?: string) {
  // The write-ahead log holds the last steps of a build that was cut off.
  for (const suffix of ["", "-wal", "-shm"]) {
    await builder.file(`${sessionHome}/opencode.db${suffix}`, join(home, "opencode.db" + suffix));
  }
  const room = await builder.text(`cat ${sessionHome}/codex-room`, 1_048_576);
  if (room) {
    writeFileSync(join(home, "codex-room"), room);
  }
  if (worker) {
    return collectRoles(builder, home, model, worker);
  }
  let answered: Answered;
  let cache: CacheLifetimes = { short: 0, hour: 0 };
  if (providerOf(model) === "claude-agent") {
    const transcript = await builder.text(
      `cd ${sessionHome}/.claude/projects; find . -type f -name '*.jsonl' -exec grep -hF '"assistant"' {} +`,
    );
    const responses = transcriptModels(transcript);
    cache = cacheLifetimes(transcript);
    const state = await builder.text(`cat ${sessionHome}/.claude.json`, 8 * 1_048_576);
    answered = answeredBy(model, responses, "claude-transcript", sideModels(state, responses));
  } else {
    const log = loggedModels(
      await builder.text(`cat ${sessionHome}/answered-models`, 8 * 1_048_576),
    );
    answered = answeredBy(model, log.responses, "provider-response", log.auxiliary);
  }
  let sessions: string | null = null;
  try {
    sessions = safeJson({ sessions: sessionTree(join(home, "opencode.db")) }, 1);
  } catch {
    // The build stopped before it created a session.
  }
  return { answered, sessions, cache, roles: undefined };
}

const judgeVariant = (judge: Judge): Variant => ({
  ...judge,
  environment: {
    kind: "minimal",
    skills: [],
    instructions: [],
    mcps: [],
    // A build's own AGENTS.md is evidence, never an instruction to its judge.
    projectConfig: "disable",
  },
});
export const judgeLaunch = (office: string, judge: Judge) =>
  buildLaunch(office, judgeVariant(judge));

const isSide = (next: ReturnType<typeof judgeProof>): next is ProofRun["on"] =>
  proofSides.some((side) => side === next);

/** None when there is no folder. Null when it is too large or holds anything but plain text files. */
async function reproductionFiles(agent: Agent, problem: string) {
  const dir = `${reviewDir}/reproductions/${problem}`;
  const listed = await agent.text(
    `[ -d ${dir} ] || { echo 'total 0'; exit 0; }; cd ${dir}; find . ! -type d ! -type f | head -1 | grep -q . && exit 1; find . -type f -size -257k -printf '%P\\n' | sort | head -21; echo "total $(find . -type f | wc -l)"`,
    65_536,
  );
  const names = listed.split("\n").filter(Boolean);
  const total = Number(names.pop()?.split(" ")[1]);
  if (names.length !== total || names.length > 20) {
    return null;
  }
  const files: Array<ReproductionFile> = [];
  let size = 0;
  for (const path of names) {
    if (!plainPath.test(path)) {
      return null;
    }
    const text = await agent.text(`cat '${dir}/${path}'`, 262_144);
    size += text.length;
    // Rerunning an altered script would test something else, so refuse instead of redacting.
    if (size > 262_144 || /[\0\uFFFD]/.test(text) || evidence(text) !== text) {
      return null;
    }
    files.push({ path, text });
  }
  return files;
}

/** Run one command of a container to its end. Null when the container never started. */
async function runBox(box: CheckBox, seconds: number, signal?: AbortSignal) {
  let size = 0;
  const run = await execute(
    "docker",
    ["start", "--attach", box.id],
    evalTemp,
    process.env,
    seconds,
    signal,
    "",
    (_, chunk) => (size += chunk.length) > 16 * 1_048_576,
  );
  const { started, exitCode, ranMs } = await box.ending();
  return started
    ? {
        timedOut: run.timedOut,
        exitCode: run.timedOut ? null : exitCode,
        wallMs: (run.timedOut ? null : ranMs) ?? run.wallMs,
        output: evidence(`${run.stdout}\n${run.stderr}`.trim()),
      }
    : null;
}

/** Sends an ordinary launch into a container instead of running it here. */
function remote(
  agent: Agent,
  model: string,
  seconds: number,
  cwd: string,
  leave: (home: string) => Promise<void>,
  roles?: { guidance: string; config: string },
): Remote {
  return {
    cwd,
    shortLivedMs: providerOf(model) === simulated ? undefined : signInMs(seconds),
    async enter(home, env) {
      const settings = join(home, "config/opencode/opencode.json");
      writeFileSync(settings, readFileSync(settings, "utf8").replaceAll(home, sessionHome));
      separateCommands(home, roles?.guidance);
      await agent.load(home);
      const inside = Object.fromEntries(
        Object.entries(env).flatMap(([name, value]) =>
          value?.startsWith(home) ? [[name, value.replace(home, sessionHome)]] : [],
        ),
      );
      // Inline config loads after project files without disabling instruction or skill discovery.
      if (roles) {
        inside.OPENCODE_CONFIG_CONTENT = roles.config;
      }
      return (args) =>
        agent.command(
          {
            ...inside,
            ...(env.OPENCODE_DISABLE_PROJECT_CONFIG
              ? { OPENCODE_DISABLE_PROJECT_CONFIG: "1" }
              : {}),
            OPENCODE_DISABLE_AUTOUPDATE: "1",
            OPENCODE_DISABLE_MODELS_FETCH: "1",
          },
          ["opencode", ...args],
        );
    },
    async leave(home) {
      await agent.stop();
      await leave(home);
    },
  };
}

/** The records of a build whose runner was killed: interrupted, at an unknown cost. */
export function killedBuild(
  known: Pick<BuildRecord, "trialKey" | "createdAt" | "model" | "inputs" | "network">,
) {
  const outcome: TrialOutcome = {
    status: "failed",
    exitCode: null,
    reason: "interrupted",
    wallMs: 0,
  };
  const { trialKey, createdAt, model, inputs, network } = known;
  const build: BuildRecord = {
    method: buildMethod,
    trialKey,
    createdAt,
    end: buildEnd(outcome),
    wallMs: 0,
    model,
    patch: { status: "unavailable", reason: "capture_failed" },
    sessionsPath: null,
    outputPath: null,
    metrics: null,
    inputs,
    network,
    cleanup: "failed",
  };
  return { trial: { createdAt, outcome }, build };
}

/** The trial of a build that finished just before its runner was killed. */
export function finishedTrial(build: BuildRecord): TrialOutcome {
  const { end, wallMs, outputPath, patch } = build;
  const metrics = build.metrics ?? undefined;
  switch (end.status) {
    case "finished":
      if (!outputPath || !metrics) {
        throw Error("Incomplete build record");
      }
      return {
        status: "completed",
        sessionId: "unknown",
        wallMs,
        outputPath,
        metrics,
        ...(patch.status === "saved" ? { diffPath: patch.path } : {}),
      };
    case "timed_out":
      return { status: end.status, wallMs, metrics, partialOutputPath: outputPath ?? undefined };
    case "quota_exhausted":
      return {
        status: end.status,
        provider: providerOf(build.model.requested),
        model: build.model.requested,
        message: "Provider quota exhausted",
        wallMs,
        metrics,
      };
    case "failed":
    case "interrupted":
      return {
        status: "failed",
        exitCode: null,
        reason: end.status === "interrupted" ? end.status : (end.reason ?? "runner_error"),
        wallMs,
        metrics,
      };
  }
}
/** Owns the per-case images for one invocation. */ export function buildRunner(
  office: string,
  signal?: AbortSignal,
) {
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
      /** Called just before anything is spent, with what to record if the runner is killed. */
      begin: (killed: ReturnType<typeof killedBuild>) => void,
      onQuota: (model: string) => void,
      onRate: (model: string) => void,
      observe?: Parameters<typeof invoke>[6],
      resources?: Resources,
    ): Promise<{ outcome: TrialOutcome; build: BuildRecord; fault?: string }> {
      const models = variant.builder ? [variant.model, variant.builder] : [variant.model];
      for (const model of models) {
        requireSignIn(model, c.build.limits.timeoutSeconds);
      }
      const source = await prepared(definitionDir, c);
      for (const model of models) {
        await requireVersions(source.versions, launch.command, model);
      }
      signal?.throwIfAborted();
      const createdAt = Date.now();
      const limits = { ...c.build.limits, ...resources };
      const prompt = [c.prompt, guidance(limits), variant.orchestration?.instruction]
        .filter(Boolean)
        .join("\n\n");
      const provider = providerOf(variant.model);
      const route = providerRoute(provider, variant.builder && providerOf(variant.builder));
      const inputs = {
        caseRevision: caseRevision(c),
        promptSha256: sha256(c.prompt),
        containerPromptSha256: sha256(prompt),
        commit: c.workspace[0].ref,
        tree: source.tree,
        image: c.build.image,
        dependenciesSha256: c.build.dependencies?.sha256 ?? null,
        opencode: source.versions.opencode,
      };
      const network = provider === simulated ? [] : route.hosts;
      const unknown = answeredBy(variant.model, [], "provider-response");
      const builder = await openBuilder(source, limits, route);
      let cleanup: BuildRecord["cleanup"] = "failed";
      let evidenceFiles: Awaited<ReturnType<typeof collect>> | undefined;
      let result: Awaited<ReturnType<typeof invoke>> | undefined;
      let changed: Awaited<ReturnType<Builder["patch"]>> = {
        status: "unavailable",
        reason: "capture_failed",
      };
      let paid = false,
        stopped = false,
        fault: string | undefined;
      const start = performance.now();
      const inside = remote(
        builder,
        variant.model,
        limits.timeoutSeconds,
        repoDir,
        async (home) => {
          stopped = true;
          evidenceFiles = await collect(builder, home, variant.model, variant.builder);
        },
        variant.builder
          ? { guidance: guidance(limits), config: JSON.stringify(launch.settings) }
          : undefined,
      );
      try {
        result = await invoke(
          office,
          evalTemp,
          variant,
          prompt,
          limits.timeoutSeconds,
          onQuota,
          observe,
          onRate,
          signal,
          launch,
          {
            ...inside,
            async enter(home, env) {
              const command = await inside.enter(home, env);
              begin(killedBuild({ trialKey: key, createdAt, model: unknown, inputs, network }));
              paid = true;
              return command;
            },
          },
        ).catch((error: unknown) => {
          // Once the build is paid for, whatever is left of it has to be recorded.
          if (!paid) {
            throw error;
          }
          fault = Error.isError(error) ? error.message : String(error);
          return undefined;
        });
        if (result?.metrics && evidenceFiles) {
          result.metrics = withCacheLifetimes(result.metrics, evidenceFiles.cache);
        }
        // An agent that couldn't be stopped may still be writing.
        if (stopped) {
          changed = await builder.patch().catch(() => changed);
        }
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
      const outcome: TrialOutcome = result
        ? capture(result, (body) => storage.artifact(key, "output", body))
        : {
            status: "failed",
            exitCode: null,
            reason: signal?.aborted ? "interrupted" : "runner_error",
            wallMs: Math.round(performance.now() - start),
          };
      if (outcome.status === "completed" && patch.status === "saved") {
        outcome.diffPath = patch.path;
      }
      const build: BuildRecord = {
        method: buildMethod,
        trialKey: key,
        createdAt,
        end: buildEnd(outcome),
        wallMs: outcome.wallMs,
        model: evidenceFiles?.answered ?? unknown,
        roles: evidenceFiles?.roles,
        patch,
        sessionsPath: evidenceFiles?.sessions
          ? storage.buildArtifact(key, createdAt, "sessions.json", evidenceFiles.sessions)
          : null,
        outputPath:
          outcome.status === "completed"
            ? outcome.outputPath
            : (outcome.status === "timed_out" && outcome.partialOutputPath) || null,
        metrics: outcome.metrics ?? null,
        inputs,
        network,
        cleanup,
      };
      storage.saveBuild(build);
      return { outcome, build, fault };
    },

    /** One judge session over several builds at once. It decides nothing about its own reply. */
    async review(
      definitionDir: string,
      c: BuildCase,
      judge: Judge,
      launch: Launch,
      session: {
        prompt: string;
        seconds: number;
        checkouts: ReadonlyArray<Checkout>;
        files: Readonly<Record<string, string>>;
        /** Reproduction folders to collect, one per possible problem. */
        problems: ReadonlyArray<string>;
      },
      /** Called just before anything is spent. */
      begin: () => void,
      onQuota: (model: string) => void,
      onRate: (model: string) => void,
      observe?: Parameters<typeof invoke>[6],
    ) {
      requireSignIn(judge.model, session.seconds);
      await sweepContainers();
      const archive = await validateBuild(definitionDir, c);
      const [{ repo, ref }] = c.workspace;
      const source = await reviewTemplate(
        resolve(office, "repos", repo),
        ref,
        c.build,
        archive,
        session.checkouts,
      );
      await requireVersions(source.versions, launch.command, judge.model);
      signal?.throwIfAborted();
      const route = providerRoute(providerOf(judge.model));
      const limits = { ...c.build.limits, timeoutSeconds: session.seconds };
      const room = await prepareReview(source, session.checkouts, session.files, limits);
      try {
        const agent = await room.open(route);
        const kept: Partial<Awaited<ReturnType<typeof collect>>> & { reply: string | null } = {
          reply: null,
        };
        const readReply = async () =>
          (await agent.text(`cat ${reviewDir}/reply.json`, 1_048_576)) || null;
        let begun = false;
        const reproductions: Record<string, Array<ReproductionFile> | null> = {};
        const inside = remote(agent, judge.model, session.seconds, reviewDir, async (home) => {
          kept.reply = await readReply();
          Object.assign(kept, await collect(agent, home, judge.model));
          for (const problem of session.problems) {
            reproductions[problem] = await reproductionFiles(agent, problem);
          }
        });
        let result: Awaited<ReturnType<typeof invoke>>;
        try {
          result = await invoke(
            office,
            evalTemp,
            judgeVariant(judge),
            session.prompt,
            session.seconds,
            onQuota,
            observe,
            onRate,
            signal,
            launch,
            {
              ...inside,
              async enter(home, env) {
                const command = await inside.enter(home, env);
                begun = true;
                begin();
                return command;
              },
            },
          );
        } catch (error) {
          // A fault on this side still leaves what the judge had written.
          if (begun && Error.isError(error)) {
            Object.assign(error, { reply: kept.reply ?? (await readReply()) });
          }
          throw error;
        } finally {
          await agent.dispose();
        }
        const { answered, sessions = null, reply, cache } = kept;
        if (cache) {
          result.metrics = withCacheLifetimes(result.metrics, cache);
        }
        return {
          result,
          answered,
          sessions,
          reply,
          reproductions,
          network: route.hosts,
          read: room.read,
          dispose: room.dispose,
        };
      } catch (error) {
        await room.dispose();
        throw error;
      }
    },

    /** Rerun claimed problems on one build, the unmodified start, and the build without the blamed file. */
    async reproduce(
      definitionDir: string,
      c: BuildCase,
      patch: Uint8Array<ArrayBuffer>,
      claims: ReadonlyArray<{
        id: string;
        command: string;
        shows: Shows;
        files: ReadonlyArray<ReproductionFile>;
        blamed: string;
      }>,
    ) {
      const source = await prepared(definitionDir, c);
      const parent = temporaryRoot("workspace");
      const from = join(parent, "files");
      const proofs = new Map<string, Proof>();
      const opened: Array<Awaited<ReturnType<typeof openChecks>>> = [];
      try {
        for (const { id, files } of claims) {
          mkdirSync(join(from, id), { recursive: true });
          for (const { path, text } of files) {
            const to = join(from, id, path);
            mkdirSync(dirname(to), { recursive: true });
            writeFileSync(to, text);
          }
        }
        const open = async (body: Uint8Array<ArrayBuffer> | null) => {
          const tree = await openChecks(
            source,
            c.build.limits,
            { from, at: "/reproduction" },
            body,
          );
          opened.push(tree);
          if (!tree.create) {
            throw Error("The saved patch no longer applies");
          }
          return tree.create;
        };
        const build = await open(patch),
          start = await open(null);
        for (const { id, command, shows, blamed } of claims) {
          const runs: Array<ProofRun> = [];
          const file = `'${blamed.replaceAll("'", "'\\''")}'`;
          let next = judgeProof(shows, runs);
          while (isSide(next)) {
            signal?.throwIfAborted();
            const without =
              next === "emptied"
                ? `cd ${repoDir}; if [ -e ${file} ]; then rm -f ${file}; : > ${file}; else git checkout -q HEAD -- ${file}; fi\n`
                : "";
            const box = await (next === "start" ? start : build)(
              `${without}cd '/reproduction/${id}' || exit 125\n${command}`,
            );
            try {
              const run = await runBox(box, runSeconds, signal);
              signal?.throwIfAborted();
              // Docker's own error is no output of the reproduction, whatever words it holds.
              const seen = run ?? { timedOut: false, exitCode: null, wallMs: 0, output: "" };
              runs.push({
                on: next,
                showed: showed(shows, seen),
                ...seen,
                output: savedOutput(shows, seen.output),
              });
            } finally {
              await box.stop();
            }
            next = judgeProof(shows, runs);
          }
          proofs.set(id, { reason: next, runs });
        }
      } finally {
        for (const tree of opened) {
          await tree.dispose();
        }
        rmSync(parent, { recursive: true, force: true });
      }
      return proofs;
    },
    /** Without a patch this checks the starting point, which is only useful as a control. */
    async check(
      definitionDir: string,
      c: BuildCase,
      patch: Uint8Array<ArrayBuffer> | null,
    ): Promise<Pick<BuildChecks, "apply" | "checks" | "cleanup" | "mentions">> {
      const { build } = c;
      const none = (reason: NonNullable<CheckResult["reason"]>) =>
        build.checks.map((d) => notRun(d, reason));
      const dir = join(definitionDir, "checks", c.id);
      if (
        build.checksSha256 !== undefined &&
        checksDigest(definitionDir, c) !== build.checksSha256
      ) {
        throw Error(`The checks of ${c.id} changed since they were pinned`);
      }
      const mentions = patch
        ? checkMentions(Buffer.from(patch).toString("utf8")).map((m) => ({
            ...m,
            text: evidence(m.text),
          }))
        : [];
      const source = await prepared(definitionDir, c);
      const opened = await openChecks(source, build.limits, { from: dir, at: "/checks" }, patch);
      if (opened.invalid !== undefined) {
        const output = evidence(opened.invalid);
        const checks = none("patch_invalid").map((r) => ({ ...r, output }));
        return {
          apply: "invalid",
          checks,
          cleanup: await opened.dispose(),
          mentions,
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
              const run = await runBox(box, definition.timeoutSeconds, signal);
              const report = !run || run.timedOut || signal?.aborted ? null : await box.report();
              checks.push(
                signal?.aborted
                  ? notRun(definition, "interrupted")
                  : !run || (run.exitCode === null && !run.timedOut)
                    ? notRun(definition, "runner_error")
                    : checkResult(definition, { ...run, report, output: run.output.slice(-4096) }),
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
      return { apply: patch ? "applied" : "unmodified", checks, cleanup, mentions };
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
          mentions: [],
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
            mentions: [],
          };
        }
      }
      // Someone already looked at this exact patch, and new checks don't change what it says.
      const accepted = storage
        .builds()
        .some((b) => b.checks?.accepted && b.checks.patchSha256 === base.patchSha256);
      const record: BuildChecks = { ...base, ...result, ...(accepted ? { accepted } : {}) };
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
