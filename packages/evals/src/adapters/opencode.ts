import { protectCredentials, protect, evidence } from "./redaction.ts";
import type { Snapshot } from "./session-db.ts";
import { installAnsweredHook, readAnswered } from "./answered.ts";
import { installHook, captureWindows } from "./signals.ts";
import { providerOf } from "../core/quota.ts";
import { object } from "../core/parse.ts";
import { monitor } from "./machine.ts";
import { Database } from "bun:sqlite";
import {
  statSync,
  readdirSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { homedir } from "node:os";
import type { Environment, Json, Variant, TrialOutcome } from "../core/types.ts";
import { temporaryRoot } from "./lifecycle.ts";
import { execute } from "./process.ts";
import { hostDb, claudeModelsKey } from "./pricing.ts";
import { isolatedRoot, snapshot, metrics } from "./session-db.ts";

const config = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode");

type Minimal = Extract<Environment, { kind: "minimal" }>;

type SkillFile = { path: string; data: string; mode: number };
function skillFiles(root: string, path = ""): Array<SkillFile> {
  const full = join(root, path),
    stat = statSync(full);
  if (stat.isDirectory()) {
    return readdirSync(full)
      .sort()
      .flatMap((name) => skillFiles(root, join(path, name)));
  }
  if (!stat.isFile()) {
    throw Error("Expected regular skill file");
  }
  return [{ path, data: readFileSync(full).toString("base64"), mode: stat.mode & 0o777 }];
}
function resources(office: string, e: Minimal) {
  const dirs = [
    process.env.OPENCODE_CONFIG_DIR,
    join(office, ".opencode"),
    process.env.OFFICE_STATE && join(process.env.OFFICE_STATE, "opencode-config"),
    config,
  ].filter((p): p is string => !!p);
  const skills = e.skills.map((name) => {
    if (name.startsWith("/")) {
      const file = readFileSync(name, "utf8");
      if (!file.trim()) {
        throw Error(`Empty skill ${name}`);
      }
      return {
        name: basename(dirname(name)),
        files: [{ path: "SKILL.md", data: Buffer.from(file).toString("base64"), mode: 0o600 }],
      };
    }
    const source = [join(office, "skills"), ...dirs.map((d) => join(d, "skills"))]
      .map((p) => join(p, name))
      .find((p) => existsSync(join(p, "SKILL.md")));
    if (!source) {
      throw Error(`Missing skill ${name}`);
    }
    return { name, files: skillFiles(source) };
  });
  const instructions = e.instructions.map((file) => readFileSync(join(office, file), "utf8"));
  const servers = Object.fromEntries(
    e.mcps.map((name) => {
      for (const path of dirs.flatMap((dir) =>
        ["opencode.jsonc", "opencode.json"].map((name) => join(dir, name)),
      )) {
        if (!existsSync(path)) {
          continue;
        }
        const settings = object(Bun.JSONC.parse(readFileSync(path, "utf8")));
        if (!settings.mcp) {
          continue;
        }
        const mcp = object(settings.mcp);
        const entry = object(mcp.servers ?? mcp)[name];
        if (entry && typeof entry === "object") {
          return [name, entry];
        }
      }
      throw Error(`Missing MCP ${name}`);
    }),
  );
  return { skills, instructions, servers };
}
export function validateEnvironment(office: string, e: Environment) {
  if (e.kind === "minimal") {
    resources(office, e);
  }
}

// OpenCode imports auth.json on first database creation. Never copy the host's history or whole auth file.
function providerAuth(provider: string, activeOnly = false) {
  if (existsSync(hostDb)) {
    const db = new Database(hostDb, { readonly: true });
    try {
      if (db.query("SELECT 1 FROM sqlite_master WHERE name='credential'").get()) {
        const row = db
          .query<{ value: string }, [string]>(
            `SELECT value FROM credential WHERE integration_id=? ${activeOnly ? "AND active=1" : ""} ORDER BY active DESC,time_created DESC LIMIT 1`,
          )
          .get(provider);
        if (row) {
          const v = object(JSON.parse(row.value));
          if (v.type === "key") {
            protect(v.key);
          } else if (v.type === "oauth") {
            protect(v.access);
            protect(v.refresh);
          }
          if (v.type === "external") {
            return v;
          }
          const metadata = object(v.metadata ?? {});
          if (v.type === "key") {
            return { type: "api", key: v.key, metadata: v.metadata };
          }
          if (v.type === "oauth") {
            return {
              type: "oauth",
              access: v.access,
              refresh: v.refresh,
              expires: v.expires,
              accountId: metadata.accountID,
              enterpriseUrl: metadata.enterpriseUrl,
            };
          }
          throw Error(`Unsupported credential for ${provider}`);
        }
      }
    } finally {
      db.close();
    }
  }
}
// OpenCode Go and Zen share the console integration and device login.
const integrationOf = (provider: string) => (provider === "opencode-go" ? "opencode" : provider);
function claudeCredentials() {
  const source = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  const credentials = readFileSync(join(source, ".credentials.json"), "utf8");
  try {
    protectCredentials(JSON.parse(credentials));
  } catch {
    protect(credentials.trim());
  }
  return credentials;
}
/**
 * The only sign-in an agent in a container may get, because it can read it: active, from a
 * subscription, and usable for this work alone. Without the refresh token it can't rotate the
 * login the owner is using. Throws when there is none.
 */
export function containerSignIn(provider: string, neededMs: number) {
  let auth: ReturnType<typeof providerAuth>;
  try {
    auth = providerAuth(integrationOf(provider), true);
  } catch {
    throw Error(`Could not provision credentials for ${provider}`);
  }
  if (auth?.type === "api") {
    throw Error(
      `Containers can't use an API key. Connect ${provider} with its subscription sign-in first`,
    );
  }
  if (!auth || (provider === "claude-agent" && auth.type !== "external")) {
    throw Error(`Containers need an active subscription sign-in. Connect ${provider} first`);
  }
  if (auth.type === "oauth") {
    return { auth: shortLived({ ...auth, refresh: "" }, auth.expires, neededMs) };
  }
  if (provider !== "claude-agent" || auth.methodID !== "claude-login") {
    throw Error(`Unsupported external login for ${provider}`);
  }
  const credentials = claudeCredentials();
  let claude: Record<string, Json>;
  try {
    claude = object(object(JSON.parse(credentials)).claudeAiOauth);
  } catch {
    throw Error("Could not read the Claude subscription login");
  }
  const { refreshToken: _, ...login } = claude;
  return {
    auth,
    claude: JSON.stringify({ claudeAiOauth: shortLived(login, login.expiresAt, neededMs) }),
  };
}
function shortLived(value: Record<string, Json>, expires: Json | undefined, neededMs: number) {
  if (typeof expires !== "number" || expires < Date.now() + neededMs) {
    throw Error("The sign-in expires before this work could finish. Refresh it, then retry");
  }
  return value;
}
// In 2.6 standalone runs resolve the model before Claude's asynchronous catalog probe finishes.
function seedClaudeModels(path: string) {
  if (!existsSync(hostDb)) {
    return;
  }
  const key = claudeModelsKey;
  const source = new Database(hostDb, { readonly: true });
  try {
    if (!source.query("SELECT 1 FROM sqlite_master WHERE name='kv'").get()) {
      return;
    }
    const row = source
      .query<{ value: string }, [string]>("SELECT value FROM kv WHERE key=?")
      .get(key);
    if (!row) {
      return;
    }
    const local = new Database(path, { create: false });
    try {
      local.run("INSERT OR IGNORE INTO kv (key,value,time_created,time_updated) VALUES (?,?,?,?)", [
        key,
        row.value,
        Date.now(),
        Date.now(),
      ]);
    } finally {
      local.close();
    }
  } finally {
    source.close();
  }
}
function fields(value: Json | undefined): Record<string, Json> {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function label(value: Json) {
  return typeof value === "string" && /^[\w .:/()+-]+$/.test(value) ? value : undefined;
}

function packageName(value: Json) {
  return typeof value === "string" && /^(@opencode\/ai\/providers\/|@ai-sdk\/)[\w-]+$/.test(value)
    ? value
    : undefined;
}

function endpoint(value: Json) {
  if (value === undefined) {
    return undefined;
  }
  // Never carry userinfo, signed queries, arbitrary path tokens or config substitutions.
  if (typeof value !== "string" || !/^https?:\/\/[\w.-]+(:\d+)?(\/(api|v\d+))*\/?$/.test(value)) {
    throw Error(
      "Unsupported minimal provider endpoint; expected a credential-free HTTP(S) base URL",
    );
  }
  return value;
}

function choices(value: Json, allowed: Array<string>) {
  return Array.isArray(value) && value.every((v) => typeof v === "string" && allowed.includes(v))
    ? value
    : undefined;
}

// Model settings, headers and bodies can contain credentials even inside one model.
function modelDefinition(model: Record<string, Json>) {
  const limit = fields(model.limit);
  const capabilities = fields(model.capabilities);
  const reasoning = fields(capabilities.reasoning);
  const modalities = ["text", "audio", "image", "video", "pdf"];
  const summaries = fields(model.settings).thinkingSummaries;
  return {
    name: label(model.name),
    family: label(model.family),
    modelID: label(model.modelID),
    id: label(model.id),
    releaseDate: label(model.releaseDate),
    release_date: label(model.release_date),
    package: packageName(model.package),
    reasoning: typeof model.reasoning === "boolean" ? model.reasoning : undefined,
    tool_call: typeof model.tool_call === "boolean" ? model.tool_call : undefined,
    limit: model.limit && {
      context: typeof limit.context === "number" ? limit.context : undefined,
      input: typeof limit.input === "number" ? limit.input : undefined,
      output: typeof limit.output === "number" ? limit.output : undefined,
    },
    capabilities: model.capabilities && {
      tools: typeof capabilities.tools === "boolean" ? capabilities.tools : undefined,
      temperature:
        typeof capabilities.temperature === "boolean" ? capabilities.temperature : undefined,
      input: choices(capabilities.input, modalities),
      output: choices(capabilities.output, modalities),
      reasoning:
        typeof reasoning.supported === "boolean"
          ? {
              supported: reasoning.supported,
              effort: choices(reasoning.effort, [
                "none",
                "minimal",
                "low",
                "medium",
                "high",
                "xhigh",
                "max",
              ]),
            }
          : undefined,
    },
    settings: summaries === "auto" ? { thinkingSummaries: summaries } : undefined,
  };
}

function customModel(provider: string, model: string) {
  const dirs = [
    process.env.OPENCODE_CONFIG_DIR,
    process.env.OFFICE_STATE && join(process.env.OFFICE_STATE, "opencode-config"),
    config,
  ];
  const paths = [
    process.env.OPENCODE_CONFIG,
    ...dirs.flatMap((dir) =>
      dir ? [join(dir, "opencode.jsonc"), join(dir, "opencode.json")] : [],
    ),
  ];
  for (const path of new Set(paths)) {
    if (!path || !existsSync(path)) {
      continue;
    }
    const host = object(Bun.JSONC.parse(readFileSync(path, "utf8")));

    const entry = fields(fields(host.providers)[provider]);
    const models = fields(entry.models);
    if (!Object.hasOwn(models, model)) {
      continue;
    }
    const baseURL = endpoint(fields(entry.settings).baseURL);
    return {
      providers: {
        [provider]: {
          name: label(entry.name),
          package: packageName(entry.package),
          api: endpoint(entry.api),
          settings: baseURL ? { baseURL } : undefined,
          models: { [model]: modelDefinition(object(models[model])) },
        },
      },
    };
  }
  return {};
}

export function resolveLaunch(office: string, modelRef: string, environment?: Environment) {
  const provider = providerOf(modelRef);
  const model = modelRef.slice(provider.length + 1).split("#")[0];
  const settings = customModel(provider, model);
  const command =
    environment?.kind === "personal"
      ? "opencode"
      : process.env.OFFICE_EVALS_OPENCODE_BIN || "opencode";
  const inputs =
    environment?.kind === "minimal"
      ? resources(office, environment)
      : { skills: [], instructions: [], servers: {} };
  return { settings, command, inputs };
}
export type Launch = ReturnType<typeof resolveLaunch>;

/** The configuration an agent runs with. A builder or lens judge brings its own permissions. */
export function agentConfig(launch: Launch, instructions: Array<string>, restricted?: boolean) {
  return JSON.stringify({
    instructions,
    mcp: { servers: launch.inputs.servers },
    ...launch.settings,
    ...(restricted ? { permissions: [{ action: "*", resource: "*", effect: "deny" }] } : {}),
  });
}

function isolatedEnv(home: string, dir: string, e: Minimal) {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH,
    OPENCODE_CLAUDE_PATH: process.env.OPENCODE_CLAUDE_PATH,
    LANG: process.env.LANG,
    HOME: home,
    XDG_CONFIG_HOME: join(home, "config"),
    XDG_DATA_HOME: join(home, "data"),
    XDG_STATE_HOME: join(home, "state"),
    XDG_CACHE_HOME: join(home, "cache"),
    OPENCODE_CONFIG_DIR: dir,
    OPENCODE_DB: join(home, "opencode.db"),
  };
  if (e.projectConfig === "disable") {
    env.OPENCODE_DISABLE_PROJECT_CONFIG = "1";
  }
  return env;
}

async function isolated(
  home: string,
  launch: Launch,
  e: Minimal & { judge?: true },
  modelRef: string,
  command: string,
  cwd: string,
  seconds: number,
  stop?: AbortSignal,
  shortLivedMs?: number,
  builder?: string,
): Promise<NodeJS.ProcessEnv> {
  const dir = join(home, "config/opencode");
  const providers = [...new Set([providerOf(modelRef), ...(builder ? [providerOf(builder)] : [])])];
  const { skills, instructions, servers } = launch.inputs;
  protectCredentials(servers);
  mkdirSync(dir, { recursive: true });
  if (providers.includes("openai")) {
    installHook(dir);
  }
  for (const provider of providers) {
    if (provider !== "claude-agent") {
      installAnsweredHook(dir, provider);
    }
  }
  for (const skill of skills) {
    const target = join(dir, "skills", skill.name);
    for (const { path, data, mode } of skill.files) {
      const dest = join(target, path);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, Buffer.from(data, "base64"), { mode });
    }
  }
  const files = instructions.map((body, i) => {
    const file = join(dir, `instruction-${i}.md`);
    writeFileSync(file, body);
    return file;
  });
  writeFileSync(join(dir, "opencode.json"), agentConfig(launch, files, e.judge), { mode: 0o600 });
  const env = isolatedEnv(home, dir, e);
  // Claude login creates the database, importing auth.json on its first start.
  for (const provider of providers.sort(
    (a, b) => Number(a === "claude-agent") - Number(b === "claude-agent"),
  )) {
    const integration = integrationOf(provider);
    const contained =
      shortLivedMs === undefined ? undefined : containerSignIn(provider, shortLivedMs);
    let auth: Record<string, Json> | undefined;
    try {
      auth = contained ? contained.auth : providerAuth(integration);
    } catch {
      throw Error(`Could not provision credentials for ${provider}`);
    }
    if (integration === "claude-agent" && auth?.type !== "external") {
      throw Error("Connect Claude Agent using the Claude subscription login first");
    }
    if (auth?.type === "external") {
      if (integration !== "claude-agent" || auth.methodID !== "claude-login") {
        throw Error(`Unsupported external login for ${provider}`);
      }
      const target = join(home, ".claude");
      mkdirSync(target, { mode: 0o700 });
      const credentials = contained?.claude ?? claudeCredentials();
      writeFileSync(join(target, ".credentials.json"), credentials, { mode: 0o600, flag: "wx" });
      // External subscription methods require the standalone login flow.
      const login = await execute(
        command,
        ["auth", "login", integration, "--method", "claude-login", "--standalone"],
        cwd,
        env,
        Math.min(seconds, 60),
        stop,
      );
      if (login.exitCode !== 0 || login.timedOut) {
        throw Error("Claude subscription login failed in the isolated home");
      }
      seedClaudeModels(join(home, "opencode.db"));
    } else if (auth) {
      mkdirSync(join(home, "data/opencode"), { recursive: true });
      writeFileSync(
        join(home, "data/opencode/auth.json"),
        JSON.stringify({ [integration]: auth }),
        {
          mode: 0o600,
        },
      );
    }
  }
  return env;
}
// OpenCode 2.6 emits the same provider error on terminal errors and scheduled retries.
// Keep raw provider responses (which can include request details) out of saved quota messages.
export function quotaSignal(source: "stdout" | "stderr", line: string) {
  let text = line;
  let rate = false;
  let resetsAt: number | undefined;
  if (source === "stdout") {
    try {
      const event = object(JSON.parse(line));
      if (event.type !== "error" && event.type !== "retry") {
        return;
      }
      const error = fields(event.error);
      const data = fields(error.data);
      const response = fields(error.response);
      const reset = error.resetsAt ?? data.resetsAt;
      const ms =
        typeof reset === "number"
          ? reset < 1e12
            ? reset * 1000
            : reset
          : typeof reset === "string"
            ? Date.parse(reset)
            : 0;
      if (Number.isSafeInteger(ms) && ms > Date.now()) {
        resetsAt = ms;
      }
      for (const code of [
        error.status,
        error.statusCode,
        data.statusCode,
        data.status,
        response.status,
      ]) {
        if (code === 402 || code === "402") {
          return { kind: "quota" as const, message: "HTTP 402", resetsAt };
        }
        if (code === 429 || code === "429") {
          rate = true;
        }
      }
      if (
        typeof error.type === "string" &&
        /^provider\.(quota|(?:free|go|budget|model-budget|chatgpt|chatgpt-workspace)-limit)$/.test(
          error.type,
        )
      ) {
        return { kind: "quota" as const, message: error.type, resetsAt };
      }
      text = [
        event.error,
        event.message,
        error.type,
        error.name,
        error.code,
        error.message,
        data.message,
        data.responseBody,
        response.body,
      ]
        .filter((v) => typeof v === "string")
        .join(" ");
    } catch {
      return;
    }
  }
  const status =
    /(?:^|\b(?:HTTP(?:\/[\d.]+)?|status(?:\s*code)?|error|code)["']?\s*[:=]?\s*)(402|429)\b/im.exec(
      text,
    );
  const normalized = text.replaceAll(/[-_]/g, " ");
  if (
    status?.[1] === "402" ||
    /\b(?:quota (?:exceeded|exhausted)|exceeded (?:your )?(?:current )?quota|insufficient quota|(?:usage|subscription|spend|budget) limit|insufficient credits?|credit balance is too low|payment required)\b/i.test(
      normalized,
    )
  ) {
    return {
      kind: "quota" as const,
      message: status?.[1] === "402" ? "HTTP 402" : "Provider quota exhausted",
      resetsAt,
    };
  }
  if (
    rate ||
    status?.[1] === "429" ||
    /\b(?:rate\s*limit(?:ed|ing|error)?|too many requests|resource exhausted)\b/i.test(normalized)
  ) {
    return { kind: "rate" as const };
  }
}

export function judgeEnvironment(
  home: string,
  office: string,
  model: string,
  command: string,
  cwd: string,
  stop?: AbortSignal,
  launch = resolveLaunch(office, model),
) {
  return isolated(
    home,
    launch,
    {
      kind: "minimal",
      judge: true,
      skills: [],
      instructions: [],
      mcps: [],
      projectConfig: "disable",
    },
    model,
    command,
    cwd,
    60,
    stop,
  );
}
/** Run the agent somewhere other than this host, from a home prepared here. */
export type Remote = {
  cwd: string;
  /** How long the sign-in has to last. Undefined when the provider needs none. */
  shortLivedMs?: number;
  enter(home: string, env: NodeJS.ProcessEnv): Promise<(args: Array<string>) => Array<string>>;
  /** End the agent, then copy its session database back into the home. */
  leave(home: string): Promise<void>;
};
export async function invoke(
  office: string,
  cwd: string,
  v: Variant,
  prompt: string,
  seconds: number,
  onQuota?: (model: string) => void,
  observe?: (data: Snapshot) => void,
  onRate?: (model: string) => void,
  stop?: AbortSignal,
  launch = resolveLaunch(office, v.model, v.environment),
  remote?: Remote,
) {
  const e = v.environment;
  let timer: ReturnType<typeof setInterval> | undefined;
  const home = e.kind === "minimal" ? temporaryRoot("home") : undefined;
  if (remote && !home) {
    throw Error("An isolated build needs a minimal environment");
  }
  try {
    const { command } = launch;
    const env =
      home && e.kind === "minimal"
        ? await isolated(
            home,
            launch,
            e,
            v.model,
            command,
            cwd,
            seconds,
            stop,
            remote?.shortLivedMs,
            v.builder,
          )
        : process.env;
    const args = [
      "run",
      "--format",
      "json",
      "--archived",

      "--model",
      v.model,
      ...(v.builder ? ["--agent", "orchestrator"] : v.agent ? ["--agent", v.agent] : []),
      ...(home ? ["--standalone"] : []),
    ];
    const provider = providerOf(v.model);
    let message: string | undefined, resetsAt: number | undefined;
    let pending = "",
      diagnostics = "";
    let sessionId: string | undefined, last: Snapshot | undefined;
    const steps = new Set<string>();
    const name = v.model.split("/").slice(1).join("/").split("#")[0];
    const configLimit = launch.settings.providers?.[provider]?.models[name]?.limit;
    const custom =
      configLimit && configLimit.context
        ? { model: v.model.split("#")[0], limit: configLimit.context }
        : undefined;
    const footprint = { peakRssBytes: 0, cpuSeconds: 0, diskBytes: 0 };
    function sample(status: string) {
      if (!sessionId && home) {
        sessionId = isolatedRoot(env.OPENCODE_DB || "");
      }
      if (!sessionId) {
        return;
      }
      const data = snapshot(
        env.OPENCODE_DB || hostDb,
        sessionId,
        status,
        steps.size,
        undefined,
        custom,
      );
      if (data) {
        last = { ...data, footprint: footprint.peakRssBytes ? { ...footprint } : undefined };
        observe?.(last);
      } else if (last && status !== "running") {
        last.metrics.partial = true;
        last.metrics.partialReasons.push("Final snapshot unavailable");
        for (const s of last.sessions) {
          if (s.sessionId === sessionId) {
            s.status = status;
            s.metrics.partial = true;
            s.metrics.partialReasons.push("Final snapshot unavailable");
          }
        }
        observe?.(last);
      }
    }
    if (observe && home && !remote) {
      timer = setInterval(() => sample("running"), 2000);
    }
    function detect(source: "stdout" | "stderr", line: string) {
      if (source === "stdout") {
        try {
          const event = object(JSON.parse(line));
          if (typeof event.sessionID === "string") {
            sessionId ??= event.sessionID;
          }
          if (event.type === "step_finish") {
            const part = object(event.part ?? {});
            steps.add(typeof part.messageID === "string" ? part.messageID : String(steps.size));
          }
        } catch {
          /* Truncated events are handled by the final parser. */
        }
      }
      if (!message) {
        const event = quotaSignal(source, line);
        if (event?.kind === "rate") {
          onRate?.(v.model);
          if (v.builder && providerOf(v.builder) !== provider) {
            onRate?.(v.builder);
          }
        }
        if (event?.kind === "quota") {
          message = event.message;
          resetsAt = event.resetsAt;
          onQuota?.(v.model);
          if (v.builder) {
            onQuota?.(v.builder);
          }
        }
      }
      return !!message;
    }
    if (evidence(prompt) !== prompt) {
      throw Error("Review prompt changed during credential setup");
    }
    const enter = home ? await remote?.enter(home, env) : undefined;
    const result = await execute(
      enter ? "docker" : command,
      enter ? enter(args) : args,
      cwd,
      enter ? process.env : env,
      seconds,
      stop,
      prompt,
      (source, chunk) => {
        if (source === "stderr") {
          const text = diagnostics + chunk;
          diagnostics = text.slice(-256);
          return detect(source, text);
        }
        const lines = (pending + chunk).split("\n");
        pending = lines.pop() ?? "";
        return lines.some((line) => detect(source, line));
      },
      observe && !remote ? (pid) => monitor(pid, home ? [home, cwd] : [cwd], footprint) : undefined,
    );
    if (home) {
      await remote?.leave(home);
    }
    if (pending) {
      detect("stdout", pending);
    }
    let error: "provider_error" | "invalid_stream" | undefined;
    let output = "";
    for (const line of result.stdout.split("\n")) {
      if (!line.trim()) {
        continue;
      }
      try {
        const event = object(JSON.parse(line));
        if (typeof event.sessionID === "string") {
          sessionId ||= event.sessionID;
        }
        if (event.type === "text") {
          const part = object(event.part);
          if (typeof part.text === "string") {
            output += part.text.replaceAll(remote?.cwd ?? cwd, "[workspace]");
          }
        }
        if (event.type === "error") {
          error = "provider_error";
        }
      } catch {
        error = "invalid_stream";
      }
    }
    if (home && !sessionId) {
      sessionId = isolatedRoot(env.OPENCODE_DB || "");
    }
    captureWindows(office, provider, home, env.OPENCODE_DB || hostDb, sessionId);
    if (v.builder && providerOf(v.builder) !== provider) {
      captureWindows(office, providerOf(v.builder), home, env.OPENCODE_DB || hostDb, sessionId);
    }
    const { wallMs, exitCode } = result;
    sample(
      message
        ? "quota_exhausted"
        : result.timedOut
          ? "timed_out"
          : stop?.aborted || exitCode !== 0 || error
            ? "failed"
            : "completed",
    );
    const usage = last?.metrics ?? metrics(env.OPENCODE_DB || hostDb, sessionId ?? "");
    const answered = home && !remote ? readAnswered(home, v.model) : undefined;
    const partial = {
      answered,
      sessionId,
      metrics: {
        ...usage,
        partial: true,
        partialReasons: [...usage.partialReasons, "Interrupted request"],
      },
    };
    if (message) {
      return {
        ...partial,
        status: "quota_exhausted" as const,
        provider,
        model: v.model,
        wallMs,
        message,
        resetsAt,
      };
    }
    if (result.timedOut) {
      return { status: "timed_out" as const, ...partial, output, wallMs };
    }
    if (stop?.aborted || exitCode !== 0 || !sessionId || error) {
      return {
        ...partial,
        status: "failed" as const,
        wallMs,
        exitCode,
        reason: stop?.aborted
          ? ("interrupted" as const)
          : (error ?? (exitCode !== 0 ? ("process_exit" as const) : ("missing_session" as const))),
      };
    }
    return {
      status: "completed" as const,
      answered,
      sessionId,
      wallMs,
      output,
      metrics: usage,
    };
  } finally {
    clearInterval(timer);
    if (home) {
      rmSync(home, { recursive: true, force: true });
    }
  }
}
export function capture(
  { answered: _, ...result }: Awaited<ReturnType<typeof invoke>>,
  save: (data: string) => string,
): TrialOutcome {
  if (result.status === "failed" || result.status === "quota_exhausted") {
    return result;
  }
  if (result.status === "timed_out") {
    return {
      status: result.status,
      sessionId: result.sessionId,
      wallMs: result.wallMs,
      metrics: result.metrics,
      partialOutputPath: result.output ? save(result.output) : undefined,
    };
  }
  const { output, ...outcome } = result;
  return { ...outcome, outputPath: save(output) };
}
