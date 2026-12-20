import { expect, test } from "bun:test";
import { filterText } from "../src/core/redact.ts";
import { id, parsePanel } from "../src/core/parse.ts";
import { protectCredentials, safeJson } from "../src/adapters/redaction.ts";

test("credential formats leave documentation and ordinary Git URLs intact", () => {
  const benign =
    "?sig=fixture Bearer authentication_middleware https://git@github.com/org Basic checks pass";
  expect(filterText(benign)).toBe(benign);
  const value = "aB9".repeat(12);
  for (const prefix of [
    "sk-",
    "ghp_",
    "AKIA",
    "ASIA",
    "AIza",
    "glpat-",
    "npm_",
    "hf_",
    "sk_live_",
  ]) {
    const token = prefix + value;
    expect(filterText(token)).toBe("[redacted]");
    expect(() => id(token)).toThrow("Invalid id");
  }
  for (const example of [
    `Authorization: Basic ${Buffer.from("user:example").toString("base64")}`,
    `Bearer ${value}`,
    `https://${value}@example.org/`,
    `?sig=${value}`,
  ]) {
    expect(filterText(example)).toContain("[redacted]");
  }
});
test("typed identity and commands survive an exact credential collision", () => {
  const name = "fixture-config-value";
  protectCredentials({ apiKey: name });
  const judge = { id: id(name), model: `fixture/${name}` };
  const command = "echo " + name;
  expect(JSON.parse(safeJson({ judge, command, reason: name }))).toEqual({
    judge,
    command,
    reason: "[redacted]",
  });
});

test("short Bearer headers are credentials and token-like judge agents are invalid", () => {
  expect(filterText("Authorization: Bearer mF_9.B5f-4.1JqM")).toBe("Authorization: [redacted]");
  expect(filterText("authorization: bearer a")).toBe("authorization: [redacted]");
  expect(filterText("Bearer authentication_middleware")).toBe("Bearer authentication_middleware");
  expect(() =>
    parsePanel({
      id: "demo",
      judges: [{ id: "one", model: "local/demo", agent: "ghp_" + "aB9".repeat(12) }],
    }),
  ).toThrow("agent");
});
