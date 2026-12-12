import { randomUUID } from "node:crypto";
import type { Usage } from "@office/core/opencode/prices";
import { iso } from "./metrics.ts";
import type { Call, Execution, Model, Request, Run, Status } from "./metrics.ts";

export const followed = [
  "session.created", "session.step.started", "session.step.ended", "session.step.failed", "session.retry.scheduled",
  "session.compaction.started", "session.compaction.ended", "session.compaction.failed", "session.execution.started",
  "session.execution.succeeded", "session.execution.interrupted", "session.execution.failed", "session.deleted",
] as const;

type Data = { sessionID: string };
type Observed<T, Fields> = { type: T; id: string; created: number; data: Data & Fields };
type Charge = { tokens?: Usage; cost?: number };
export type Observation =
  | Observed<"session.created", { parentID?: string }>
  | Observed<"session.step.started", { assistantMessageID: string; model: Model; started: number }>
  | Observed<"session.step.ended" | "session.step.failed", Charge & { assistantMessageID: string; finish?: string }>
  | Observed<"session.retry.scheduled", { assistantMessageID: string; attempt: number }>
  | Observed<"session.compaction.started", { reason: "manual" | "auto" }>
  | Observed<"session.compaction.ended" | "session.compaction.failed", Charge & { reason: "manual" | "auto"; model?: Model }>
  | Observed<"session.execution.interrupted", { reason: string }>
  | Observed<"session.execution.started" | "session.execution.succeeded" | "session.execution.failed" | "session.deleted", unknown>;

export function execution(sessionId: string | null, start: number, parent?: Execution, generation?: { role: string; callId: string }): Execution {
  return {
    id: randomUUID(), parentId: parent?.id ?? null, parentToolCallId: generation?.callId ?? null,
    type: generation ? "generation" : parent ? "subagent" : "coordinator",
    sessionId, start, status: "running", role: generation?.role ?? (parent ? null : "coordinator"), task: null,
  };
}

export function request(owner: Execution, start: number, kind: Request["kind"], messageId: string | null, model?: Model): Request {
  return { id: randomUUID(), executionId: owner.id, start, kind, messageId, model, status: "running", finishReason: null, retries: 0 };
}

export function finish(item: Execution | Call | Request, status: Status, at: number) {
  item.status = status;
  item.end = Math.max(at, item.start);
}

export class Tracker {
  readonly sessions = new Map<string, Execution>();
  readonly seen = new Set<string>();
  readonly pending = new Set<string>();
  readonly steps = new Map<string, Request>();
  readonly retryCounts = new Map<string, number>();
  readonly compacting = new Map<string, number>();
  readonly calls = new Map<string, Call>();

  constructor(readonly run: Run) {
    if (run.root.sessionId) {
      this.sessions.set(run.root.sessionId, run.root);
    }
  }

  child(parent: Execution, id: string, at: number) {
    const known = this.sessions.get(id);

    if (known) {
      return known;
    }
    const item = execution(id, at, parent);

    this.sessions.set(id, item);
    this.run.executions.push(item);
    return item;
  }

  tool(owner: Execution, id: string, message: string, name: string, at: number) {
    const call: Call = {
      id, executionId: owner.id, requestId: this.steps.get(message)?.id ?? null, name,
      status: "running", start: at, outputBytes: null, errorCode: null,
    };

    this.calls.set(id, call);
    this.run.tools.push(call);
    return call;
  }

  stop(status: Status, at: number) {
    for (const item of [...this.run.executions, ...this.run.tools, ...this.run.requests]) {
      if (item.status === "running" && item !== this.run.root) {
        finish(item, "interrupted", at);
        this.run.gaps.add("Execution ended with unfinished work");
      }
    }
    finish(this.run.root, status, at);
  }

  observe(event: Observation) {
    const session = event.data.sessionID;
    const owner = this.sessions.get(session);
    const at = event.created;

    if (!owner || this.seen.has(event.id)) {
      return;
    }
    this.seen.add(event.id);
    switch (event.type) {
      case "session.created":
        break;
      case "session.execution.started":
        owner.status = "running";
        delete owner.end;
        break;
      case "session.step.started": {
        const { assistantMessageID, model, started } = event.data;
        const row = this.steps.get(assistantMessageID);

        if (row) {
          row.model = model;
        } else {
          const step = request(owner, started, "primary", assistantMessageID, model);

          step.retries = this.retryCounts.get(assistantMessageID) ?? 0;
          this.run.requests.push(step);
          this.steps.set(assistantMessageID, step);
        }
        break;
      }
      case "session.retry.scheduled": {
        const step = this.steps.get(event.data.assistantMessageID);

        if (step) {
          step.retries = Math.max(step.retries, event.data.attempt);
        } else {
          this.retryCounts.set(event.data.assistantMessageID, event.data.attempt);
        }
        break;
      }
      case "session.step.ended":
      case "session.step.failed": {
        const { assistantMessageID, cost, tokens, finish: reason } = event.data;
        let step = this.steps.get(assistantMessageID);

        if (!step) {
          this.run.gaps.add("Missing step start");
          step = request(owner, at, "primary", assistantMessageID);
          this.steps.set(assistantMessageID, step);
          this.run.requests.push(step);
        }
        if (!tokens) {
          this.run.gaps.add("Missing step usage");
        }
        step.tokens = tokens;
        step.cost = cost;
        step.finishReason = reason ?? null;
        finish(step, event.type === "session.step.ended" ? "completed" : "failed", at);
        break;
      }
      case "session.compaction.started":
        this.compacting.set(session, at);
        break;
      case "session.compaction.ended":
      case "session.compaction.failed": {
        const { model, tokens, cost, reason } = event.data;
        const status = event.type === "session.compaction.ended" ? "completed" : "failed";
        const row = request(owner, this.compacting.get(session) ?? at, "compaction", null, model);

        this.compacting.delete(session);
        row.tokens = tokens;
        row.cost = cost;
        finish(row, status, at);
        if (!tokens) {
          this.run.gaps.add("Missing compaction usage");
        }
        this.run.requests.push(row);
        this.run.compactions.push({ eventId: event.id, sessionId: session, executionId: owner.id, at: iso(at), reason, status, requestIds: [row.id] });
        break;
      }
      case "session.execution.succeeded":
      case "session.execution.failed":
      case "session.execution.interrupted":
      case "session.deleted": {
        if (event.type === "session.deleted" && owner.status !== "running") {
          return;
        }
        const cancelled = event.type === "session.execution.interrupted" && event.data.reason === "user";
        const status = cancelled ? "cancelled" : event.type === "session.execution.succeeded" ? "completed" : event.type === "session.execution.failed" ? "failed" : "interrupted";

        if (status === "completed" && this.pending.has(session)) {
          return;
        }
        if (owner === this.run.root) {
          this.stop(status, at);
        } else {
          finish(owner, status, at);
        }
        break;
      }
    }
  }
}