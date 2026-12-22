import { captureWindows } from "./signals.ts";
import { awaitAnswered, readAnswered } from "./answered.ts";
import { protect, evidence } from "./redaction.ts";
import { supervised } from "./process.ts";
import { temporaryRoot } from "./lifecycle.ts";
import { createInterface } from "node:readline";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { judgeKey } from "../core/votes.ts";
import { providerOf } from "../core/quota.ts";
import type { Answered, Judge, Json, SessionTreeMetrics } from "../core/types.ts";
import { object, text } from "../core/parse.ts";
import type { Launch } from "./opencode.ts";
import { judgeEnvironment, quotaSignal } from "./opencode.ts";
import { monitor } from "./machine.ts";
import { snapshot, judgeUsage } from "./session-db.ts";
import type { Snapshot } from "./session-db.ts";

type Event = { type: string; data: Record<string, Json> };
type End = "completed" | "failed" | "interrupted" | "timed_out" | "quota_exhausted";
type Request = {
  judge: Judge;
  prompt: string;
  seconds: number;
  observe?: (data: Snapshot) => void;
  /** Called just before anything is spent. */
  begin?: () => void;
};
// Another judge transport need not know which model answered.
type Settled = {
  sessionId: string;
  wallMs: number;
  metrics: SessionTreeMetrics;
  answered?: Answered;
};
type Signals = {
  launches?: ReadonlyMap<string, Launch>;
  signal?: AbortSignal;
  quota: (model: string) => void;
  rate: (model: string) => void;
};

async function open(
  office: string,
  judge: Judge,
  signals: Signals,
  stop: AbortSignal,
  command: string,
  evict: () => void,
) {
  const root = temporaryRoot("server"),
    home = join(root, "home"),
    cwd = join(root, "work");
  const serverId = crypto.randomUUID();
  const lifetime = new AbortController();
  const ready = Promise.withResolvers<void>();
  const listeners = new Map<string, (e: Event) => void>();
  const footprint = { peakRssBytes: 0, cpuSeconds: 0, diskBytes: 0 };
  let terminate: (() => void) | undefined,
    release: (() => void) | undefined,
    exited = Promise.resolve();
  function lost() {
    if (lifetime.signal.aborted) {
      return;
    }
    evict();
    lifetime.abort();
    terminate?.();
    ready.resolve();
    for (const notify of listeners.values()) {
      notify({ type: "lost", data: {} });
    }
  }
  async function close() {
    stop.removeEventListener("abort", lost);
    lost();
    await exited;
    release?.();
    rmSync(root, { recursive: true, force: true });
  }
  try {
    mkdirSync(cwd);
    mkdirSync(home);
    const env = await judgeEnvironment(
      home,
      office,
      judge.model,
      command,
      cwd,
      stop,
      signals.launches?.get(judge.model),
    );
    stop.throwIfAborted();
    const password = crypto.randomUUID();
    protect(password);
    const headers = {
      Authorization: "Basic " + Buffer.from("opencode:" + password).toString("base64"),
      "Content-Type": "application/json",
      "x-opencode-directory": cwd,
    };
    protect(headers.Authorization.slice(6));
    const { child, interrupt } = supervised(
      command,
      ["serve", "--hostname", "127.0.0.1", "--port", "0"],
      cwd,
      { ...env, OPENCODE_SERVER_PASSWORD: password },
    );
    child.stdin.end();
    child.stderr.resume();
    const address = Promise.withResolvers<string>();
    exited = new Promise<void>((resolve) => {
      const finish = () => {
        address.resolve("");
        lost();
        resolve();
      };
      child.once("error", finish);
      child.once("exit", finish);
    });
    terminate = interrupt;
    stop.addEventListener("abort", lost, { once: true });
    if (child.pid) {
      release = monitor(child.pid, [root], footprint);
    }
    const startup = setTimeout(lost, 15_000);
    const lines = createInterface({ input: child.stdout });
    lines.on("line", (line) => {
      const url = /listening on (http:\/\/127\.0\.0\.1:\d+)\/?\s*$/.exec(line)?.[1];
      if (url) {
        address.resolve(url + "/api");
      }
    });
    const base = await address.promise;
    async function api(path: string, body?: unknown, signal = lifetime.signal) {
      const response = await fetch(base + path, {
        headers,
        signal,
        redirect: "error",
        method: body ? "POST" : "GET",
        body: body ? JSON.stringify(body) : undefined,
      });
      if (!response.ok) {
        throw Error("Judge API: HTTP " + response.status);
      }
      return response;
    }
    async function consume() {
      const stream = await api("/event");
      if (!stream.body) {
        throw Error("Missing judge event stream");
      }
      let pending = "";
      for await (const chunk of stream.body.pipeThrough(new TextDecoderStream())) {
        const lines = (pending + chunk).split("\n");
        pending = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.startsWith("data:")) {
            continue;
          }
          let event;
          try {
            event = object(JSON.parse(line.slice(5)));
          } catch {
            continue;
          }
          if (event.type === "server.connected") {
            ready.resolve();
            continue;
          }
          if (typeof event.type !== "string" || !event.type.startsWith("session.")) {
            continue;
          }
          if (!event.data || typeof event.data !== "object" || Array.isArray(event.data)) {
            continue;
          }
          const data = event.data;
          if (typeof data.sessionID === "string") {
            listeners.get(data.sessionID)?.({ type: event.type, data });
          }
        }
      }
    }
    void consume().then(lost, lost);
    await ready.promise;
    clearTimeout(startup);
    if (lifetime.signal.aborted) {
      throw Error("Judge server failed its startup check");
    }
    stop.removeEventListener("abort", lost);
    const provider = providerOf(judge.model);
    const [id, variant] = judge.model.slice(provider.length + 1).split("#");
    const model = { providerID: provider, id, variant };
    async function run({ prompt, seconds, observe, begin }: Request) {
      stop.throwIfAborted();
      const started = Date.now(),
        deadline = AbortSignal.timeout(seconds * 1000);
      const signal = AbortSignal.any([deadline, lifetime.signal, stop]);
      let created;
      try {
        created = object(
          await (
            await api("/session", { title: "Judge", model, agent: judge.agent }, signal)
          ).json(),
        );
      } catch (error) {
        if (!signal.aborted) {
          throw error;
        }
        const metrics = judgeUsage("", model).snapshot("failed", 0).metrics;
        return {
          status: deadline.aborted ? ("timed_out" as const) : ("interrupted" as const),
          wallMs: Date.now() - started,
          metrics,
          sessionId: undefined,
          answered: undefined,
        };
      }
      const sid = text(object(created.data).id, "session");
      const path = "/session/" + encodeURIComponent(sid);
      const ended = Promise.withResolvers<End>();
      let lastDelta = 0,
        output = "",
        firstTokenAt: number | null = null,
        steps = 0,
        message = "",
        resetsAt: number | undefined,
        rateReported = false;
      const stream = judgeUsage(sid, model);
      function publish(status: End | "running") {
        const state = status === "interrupted" ? "failed" : status;
        const db =
          status === "running" ? undefined : snapshot(join(home, "opencode.db"), sid, state, steps);
        const data = stream.snapshot(state, steps, db);
        if (status !== "completed" && status !== "running") {
          data.metrics.partial = true;
          if (!data.metrics.partialReasons.includes("Interrupted request")) {
            data.metrics.partialReasons.push("Interrupted request");
          }
        }
        const session = data.sessions[0];
        if (status === "interrupted") {
          session.statusReason = "interrupted";
        }
        observe?.({ ...data, firstTokenAt, serverId, footprint });
        return data.metrics;
      }
      function receive({ type, data }: Event) {
        switch (type) {
          case "lost":
          case "session.execution.interrupted":
            ended.resolve("interrupted");
            break;
          case "session.step.started":
            rateReported = false;
            steps++;
            publish("running");
            break;
          case "session.step.first-token":
          case "session.text.delta":
          case "session.reasoning.delta":
            if (firstTokenAt === null || Date.now() - lastDelta >= 2000) {
              lastDelta = Date.now();
              firstTokenAt ??= lastDelta;
              publish("running");
            }
            break;
          case "session.text.ended":
            if (typeof data.text === "string") {
              output += data.text;
            }
            break;
          case "session.usage.updated":
          case "session.step.ended":
            if (data.tokens) {
              try {
                stream.update(
                  type,
                  data.tokens,
                  data.cost ?? 0,
                  typeof data.assistantMessageID === "string" ? data.assistantMessageID : undefined,
                );
              } catch {
                break;
              }
              publish("running");
            }
            break;
          case "session.execution.succeeded":
            ended.resolve("completed");
            break;
          case "session.retry.scheduled":
          case "session.execution.failed":
          case "session.step.failed": {
            const reason = quotaSignal(
              "stdout",
              JSON.stringify({ type: "error", error: data.error }),
            );
            if (reason?.kind === "rate" && !rateReported) {
              rateReported = true;
              signals.rate(judge.model);
            }
            if (reason?.kind === "quota") {
              message = reason.message;
              resetsAt = reason.resetsAt;
              signals.quota(judge.model);
              ended.resolve("quota_exhausted");
            } else if (type === "session.execution.failed") {
              ended.resolve("failed");
            }
            break;
          }
        }
      }
      const abort = () => ended.resolve(deadline.aborted ? "timed_out" : "interrupted");
      listeners.set(sid, receive);
      signal.addEventListener("abort", abort, { once: true });
      let status: End;
      publish("running");
      if (evidence(prompt) !== prompt) {
        listeners.delete(sid);
        signal.removeEventListener("abort", abort);
        throw Error("Judge packet changed during credential setup");
      }
      try {
        begin?.();
        await (await api(path + "/prompt", { text: prompt, delivery: "steer" }, signal)).text();
        status = await ended.promise;
      } catch {
        status = deadline.aborted ? "timed_out" : "interrupted";
      } finally {
        signal.removeEventListener("abort", abort);
      }
      if (
        (status === "timed_out" || status === "quota_exhausted" || status === "interrupted") &&
        !lifetime.signal.aborted
      ) {
        await api(path + "/interrupt", {}, AbortSignal.timeout(2000))
          .then((r) => r.text())
          .catch(lost);
      }
      listeners.delete(sid);
      // The provider can report quota before the prompt HTTP connection fails.
      if (message) {
        status = "quota_exhausted";
      }
      const metrics = publish(status);
      captureWindows(office, provider, home, join(home, "opencode.db"), sid);
      const wallMs = Date.now() - started;
      const answered =
        status === "completed"
          ? await awaitAnswered(home, judge.model, sid)
          : readAnswered(home, judge.model, sid);
      const common: Settled = {
        sessionId: sid,
        wallMs,
        metrics,
        answered,
      };
      if (status === "completed") {
        return { ...common, status, output };
      }
      if (status === "quota_exhausted") {
        return { ...common, status, model: judge.model, provider, message, resetsAt };
      }
      return { ...common, status };
    }
    return { run, close };
  } catch (error) {
    await close();
    throw error;
  }
}

export function judgeExecutor(
  office: string,
  signals: Signals,
  command = process.env.OFFICE_EVALS_OPENCODE_BIN || "opencode",
) {
  const servers = new Map<string, ReturnType<typeof open>>();
  const users = new Map<ReturnType<typeof open>, number>();
  const closing = new Set<Promise<void>>();
  function reclaim(server: ReturnType<typeof open>) {
    if (users.has(server)) {
      return;
    }
    const cleanup = server.then(
      (s) => s.close(),
      () => {},
    );
    closing.add(cleanup);
    void cleanup.then(
      () => closing.delete(cleanup),
      () => {
        /* Disposal reports failed cleanup. */
      },
    );
  }
  const dispose = new AbortController();
  const stop = signals.signal ? AbortSignal.any([dispose.signal, signals.signal]) : dispose.signal;
  const active = new Set<Promise<unknown>>();
  return {
    get cancelled() {
      return stop.aborted;
    },
    async run(request: Request) {
      stop.throwIfAborted();
      const key = judgeKey(request.judge);
      let server = servers.get(key);
      if (!server) {
        const evict = () => {
          if (server && servers.get(key) === server) {
            servers.delete(key);
            reclaim(server);
          }
        };
        server = open(
          office,
          request.judge,
          signals,
          stop,
          signals.launches?.get(request.judge.model)?.command ?? command,
          evict,
        );
        void server.catch(evict);
        servers.set(key, server);
      }
      users.set(server, (users.get(server) ?? 0) + 1);
      const task = server.then((instance) => instance.run(request));
      active.add(task);
      try {
        return await task;
      } finally {
        active.delete(task);
        const remaining = (users.get(server) ?? 1) - 1;
        if (remaining) {
          users.set(server, remaining);
        } else {
          users.delete(server);
          if (servers.get(key) !== server) {
            reclaim(server);
          }
        }
      }
    },
    async [Symbol.asyncDispose]() {
      dispose.abort();
      await Promise.allSettled(active);
      await Promise.all(
        [...servers.values()].map(async (s) => (await s.catch(() => undefined))?.close()),
      );
      await Promise.all(closing);
    },
  };
}
