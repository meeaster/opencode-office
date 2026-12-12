import { expect, test } from "bun:test";
import { join } from "node:path";
import { packageProject, read, write } from "../support/package-project.ts";
import type { AppliedSettings } from "../../sdk/applied-settings.ts";
import { snapshotPath } from "./applied-settings.fixture.ts";

test("check reports what sessions hide from the applied settings, and compares them by value", async () => {
  using o = await packageProject();
  const { dir, cli, select } = o;
  const snapshot = join(dir, snapshotPath);

  cli(0, "sync", "--packages");
  // The same settings with the packages' and their settings' keys reversed are still the applied ones.
  const { packages }: { packages: Record<string, AppliedSettings> } = JSON.parse(read(snapshot));
  const reversed = Object.entries(packages).reverse().map(([name, settings]) => [name, Object.fromEntries(Object.entries(settings).reverse())] as const);

  write(snapshot, JSON.stringify({ packages: Object.fromEntries(reversed) }));
  expect(cli(0, "check")).toMatch(/^ok\s+package office: .*settings valid and applied/m);

  // Edited, not yet applied: the report is of what the plugin still hides.
  select([], { office: { ignore_claude_synced_skills: false, ignore_skill_folders: ["unapplied/skills"] } });
  let checked = cli(1, "check");

  expect(checked).toContain("run office sync");
  expect(JSON.parse(o.cli(0, "settings", "get", "office")).ignore_claude_synced_skills).toBe(true);
  expect(checked).not.toContain("unapplied/skills");

  cli(0, "sync", "--packages");
  checked = cli(0, "check");
  expect(checked).toContain("unapplied/skills");
  expect(checked).not.toContain("ignored skill folders: ~/.claude/skills/synced");
}, 60_000);
