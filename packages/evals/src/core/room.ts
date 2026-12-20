export type WindowReading = {
  provider: "opencode-go" | "claude-agent" | "openai";
  window: "5h" | "weekly" | "monthly";
  usedPercent: number;
  resetsAt: number;
  observedAt: number;
  source: "go.usage" | "native.rateLimit" | "codex.rate_limits" | "x-codex";
};
