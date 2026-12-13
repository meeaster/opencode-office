// The context engine's one accounting pass and its first-turn reading, with known sections.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { Schema } from "effect";
import { firstTurn, StoredMessage } from "../context/first-turn.ts";
import { account, allocate, lifecycleOf } from "../context/report.ts";
import type { Evidence, Section } from "../context/report.ts";
import { firstTurnMessages, runtimeSkill, sections, sentinel } from "./context.fixture.ts";

const office = "/studio";

const evidence = (): Evidence => ({
  office,
  home: "/home/owner",
  packages: new Set(["executor", "office", "browser", "knowledge"]),
  configMcp: new Map([["browse", "browser"]]),
  plugins: [
    { id: "opencode.tool.read", builtin: true, status: "active" },
    { id: "executor", builtin: false, status: "active", path: join(office, ".opencode/plugins/executor") },
    { id: "office", builtin: false, status: "active", path: join(office, ".opencode/plugins/office") },
  ],
  bundles: new Map([["executor", `"office-executor"`], ["office", `"office config" "browse"`]]),
  skills: [
    { id: "executor", name: "executor", path: runtimeSkill(office, "executor"), bodyChars: 10 },
    { id: "hidden", name: "hidden", path: runtimeSkill(office, "hidden"), bodyChars: 20 },
    { id: "lonely", name: "lonely", path: join(office, ".agents/skills/lonely/SKILL.md"), bodyChars: 1 },
  ],
  mcp: [{ name: "office-executor", status: "connected" }, { name: "browse", status: "connected" }],
});

const of = (factor: number) => {
  const { system, tools } = sections(office, factor, true);
  const all: Array<Section> = [...system.map(item => ({ slot: "system" as const, ...item })), ...tools.map(item => ({ slot: "tools" as const, ...item }))];
  const sized = all.reduce((sum, item) => sum + item.tokens, 0);

  return { all, sized, accounting: account(all, sized + 7, evidence(), () => "current") };
};

describe("accounting", () => {
  test.each([3, 4, 7])("divides each section once, with explicit framing and residual (chars per token %d)", factor => {
    const { all, accounting } = of(factor);
    const items = accounting.contributions;

    expect(items.reduce((sum, item) => sum + (item.estimatedTokens ?? 0), 0)).toBe(accounting.total);
    expect(items.filter(item => item.kind === "unassigned")).toEqual([expect.objectContaining({ estimatedTokens: 7, confidence: "unknown" })]);

    for (const section of all) {
      const spans = items.filter(item => item.source === section.source && item.kind !== "unassigned");

      expect(spans.reduce((sum, item) => sum + (item.estimatedTokens ?? 0), 0)).toBe(section.tokens);
      expect(spans.reduce((sum, item) => sum + item.chars, 0)).toBe(section.chars);
      expect(spans.every(item => item.lifecycle === lifecycleOf(section))).toBe(true);
    }
    expect(items.filter(item => item.kind === "framing").every(item => item.owner === "OpenCode")).toBe(true);
    expect(new Set(items.map(item => item.id)).size).toBe(items.length);
  });

  test("keeps each span's own text, which together rebuild the section", () => {
    const { all, accounting } = of(4);

    for (const section of all) {
      const spans = accounting.contributions.filter(item => item.source === section.source);

      expect(spans.map(item => accounting.texts.get(item.id)).join("")).toBe(section.text ?? "");
    }
  });

  test("charges shown schemas and advertised skills only", () => {
    const { accounting } = of(4);
    const names = (kind: string) => accounting.contributions.filter(item => item.kind === kind).map(item => item.name);

    expect(names("shown schemas")).toEqual(["browse"]);
    expect(names("catalog line")).toEqual(["office-executor", "browse", "automation"]);
    expect(names("skill advertisement")).toEqual(["executor", "lonely", "report"]);
    expect(accounting.inventory.skills.find(found => found.id === "hidden")).toMatchObject({ advertised: false, owner: "executor" });
  });

  test("separates confirmed, inferred and unknown ownership", () => {
    const { accounting } = of(4);
    const owner = (kind: string, name: string) => {
      const item = accounting.contributions.find(found => found.kind === kind && found.name === name);

      return item && [item.owner, item.scope, item.confidence];
    };

    expect(owner("MCP instructions", "browse")).toEqual(["browser", "local", "confirmed"]);
    expect(owner("MCP instructions", "office-executor")).toEqual(["executor", "local", "inferred"]);
    expect(owner("instruction entry", "office config")).toEqual(["office", "local", "inferred"]);
    expect(owner("instruction entry", "stray")).toEqual(["unknown", "unknown", "unknown"]);
    expect(owner("skill advertisement", "executor")).toEqual(["executor", "local", "confirmed"]);
    expect(owner("skill advertisement", "lonely")).toEqual(["local skills", "local", "unknown"]);
    expect(owner("skill advertisement", "report")).toEqual(["unknown", "unknown", "unknown"]);
    expect(owner("tool definition", "read")).toEqual(["OpenCode", "built-in", "inferred"]);
    expect(owner("tool definition", "mystery")).toEqual(["unknown", "unknown", "unknown"]);
    expect(owner("AGENTS.md", join(office, "AGENTS.md"))).toEqual(["AGENTS.md", "local", "confirmed"]);
  });

  test("an ID names one occurrence: repeated names differ and the same snapshot gives the same IDs", () => {
    const first = of(4).accounting.contributions.map(item => item.id);

    expect(of(4).accounting.contributions.map(item => item.id)).toEqual(first);
    expect(of(4).accounting.contributions.filter(item => item.name === "office-executor").map(item => item.id)).toHaveLength(2);
    expect(of(5).accounting.contributions.map(item => item.id)).not.toEqual(first);
  });

  test("allocates by share and gives rounding to the largest remainders", () => {
    expect(allocate(10, [1, 1, 1])).toEqual([4, 3, 3]);
    expect(allocate(5, [0, 0])).toEqual([5, 0]);
    expect(allocate(100, [50, 30, 20])).toEqual([50, 30, 20]);
  });
});

const skillOwner = () => ({ owner: "executor", scope: "local" as const, confidence: "confirmed" as const, evidence: "file" });

const turn = (messages: ReadonlyArray<unknown>) => firstTurn(Schema.decodeUnknownSync(Schema.Array(StoredMessage))(messages), undefined, [], skillOwner, skill => (skill === "executor" ? "s3.1-abc" : undefined));

describe("first turn", () => {
  test("reads the submitted message, not the first user-role item", () => {
    const result = turn([{ id: "msg_s0", type: "synthetic", text: "before" }, ...firstTurnMessages.slice(1)]);

    expect(result.state).toBe("available");
    expect(result.contributions.map(item => [item.kind, item.owner])).toEqual([
      ["synthetic addition", "unknown"],
      ["skill attachment", "executor"],
      ["submitted text", "you"],
      ["attachment", "you"],
      ["synthetic addition", "unknown"],
    ]);
    expect(result.contributions[1].related).toEqual(["s3.1-abc"]);
    expect([...result.texts.values()].join("")).not.toContain(`${sentinel}-BYTES`);
  });

  test("tells empty, missing and compacted-away first turns apart", () => {
    expect(turn([]).state).toBe("empty");
    expect(turn([{ id: "msg_a", type: "assistant" }])).toMatchObject({ state: "unavailable", reason: "no submitted user message is stored" });
    expect(turn([{ id: "msg_c", type: "compaction" }, ...firstTurnMessages])).toMatchObject({ state: "unavailable", contributions: [] });
  });
});