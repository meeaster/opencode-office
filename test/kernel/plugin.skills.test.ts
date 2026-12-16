import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Location } from "@opencode/plugin/effect";
import type { Skill } from "@opencode/plugin/effect";
import type { SkillEditor } from "@opencode/plugin/effect/skill";
import { Effect, Schema, Stream } from "effect";

import type { AppliedSettings } from "../../sdk/applied-settings.ts";
import { officePlugin, skillEditor, startPlugin } from "../support/plugin-office.fixture.ts";
import type { Host as ArtifactShareHost } from "../../packages/artifact-share/plugin/index.ts";
import type { Host as AwsHost } from "../../packages/aws/plugin/index.ts";
import type { Host as BrowserHost } from "../../packages/browser/plugin/index.ts";
import type { Host as DesignHost } from "../../packages/design/plugin/index.ts";
import type { Host as DesktopHost } from "../../packages/desktop/plugin/index.ts";
import type { Host as FanoutHost } from "../../packages/fanout/plugin/index.ts";
import type { Host as GitHubHost } from "../../packages/github/plugin/index.ts";
import type { Host as KnowledgeHost } from "../../packages/knowledge/plugin/index.ts";
import type { Host as OpenCodeHost } from "../../packages/opencode/plugin/index.ts";
import type { Host as OfficeHost } from "../../packages/office/plugin/index.ts";
import type { Host as SkillsHost } from "../../packages/skills/plugin/index.ts";
import type { Host as WorkflowsHost } from "../../packages/workflows/plugin/index.ts";

/** What every plugin below calls, so one context starts each. */
type Host = ArtifactShareHost & AwsHost & BrowserHost & DesignHost & DesktopHost & FanoutHost & GitHubHost & KnowledgeHost & OfficeHost & OpenCodeHost & SkillsHost & WorkflowsHost;

const opencode = { ignore_claude_synced_skills: true, ignore_skill_folders: [] };
const cases: Array<{ name: string; id: string; settings: AppliedSettings }> = [
  { name: "artifact-share", id: "share-artifact", settings: { url: "https://example.github.io/artifacts", title: "Artifacts", theme: "paper" } },
  { name: "aws", id: "floci", settings: { emulator: true, port: 4566, ui_port: 4500, storage: "memory" } },
  { name: "browser", id: "browser-automation", settings: { agent_browser_tools: "", browse: false, system_chrome: false } },
  { name: "design", id: "doop", settings: { port: 41_441, url: "", executor_app: true, opencode_mcp: true, oauth: true } },
  { name: "desktop", id: "office-desktop", settings: { port: 47_831 } },
  { name: "fanout", id: "fanout", settings: {} },
  { name: "github", id: "github", settings: { opencode_mcp: true, executor_app: true, readonly: false, act: true } },
  { name: "knowledge", id: "knowledge-base", settings: {} },
  { name: "opencode", id: "opencode-plugin", settings: opencode },
  { name: "opencode", id: "opencode-sessions", settings: opencode },
  { name: "office", id: "office", settings: {} },
  { name: "skills", id: "skill-creator", settings: {} },
  { name: "workflows", id: "write-workflow", settings: {} },
];

for (const { name, id, settings } of cases) {
  test(`${name} keeps its last good ${id} skill on reload and reads the repaired file`, async () => {
    const office = mkdtempSync(join(tmpdir(), `${name}-skills-`));
    let close: (() => Promise<void>) | undefined;

    try {
      const plugin = await officePlugin<Host>(name, office, { [name]: settings });
      const transforms: Array<(editor: SkillEditor) => void> = [];
      const location = Schema.decodeUnknownSync(Location.Info)({ directory: office, project: { id: "fixture", directory: office, canonical: office } });

      const skills = () => {
        const added = new Map<string, Skill.Info>();

        for (const transform of transforms) {
          transform(skillEditor(skill => { added.set(skill.id, skill); }));
        }

        return added;
      };

      const registered = { dispose: Effect.void };

      close = await startPlugin(plugin, {
        location,
        skill: { transform: callback => Effect.sync(() => (transforms.push(callback), registered)), list: () => Effect.succeed({ data: [], location }), reload: () => Effect.void },
        experimental: { automation: { create: () => Effect.die("not called"), list: () => Effect.succeed([]), delete: () => Effect.die("not called") } },
        event: { subscribe: () => Stream.empty },
        model: { list: () => Effect.die("not called") },
        session: { prompt: () => Effect.die("not called"), wait: () => Effect.void, context: () => Effect.succeed([]), generate: () => Effect.die("not called"), remove: () => Effect.void, create: () => Effect.die("not called"), list: () => Effect.die("not called"), switchModel: () => Effect.die("not called"), hook: () => Effect.succeed(registered), instructions: { entry: { put: () => Effect.void } }, compact: () => Effect.die("not called") },
        agent: { transform: () => Effect.succeed(registered), reload: () => Effect.void },
        mcp: { transform: () => Effect.succeed(registered), reload: () => Effect.void, list: () => Effect.succeed({ data: [], location }) },
        tool: { hook: () => Effect.succeed(registered), reload: () => Effect.void, transform: () => Effect.succeed(registered) },
        permission: { hook: () => Effect.succeed(registered), assert: () => Effect.die("not called") },
      });

      const original = skills().get(id);

      expect(original).toBeDefined();

      if (!original) {
        throw new Error(`${id} did not register`);
      }
      const text = readFileSync(original.path, "utf8");

      rmSync(original.path);
      expect(skills().get(id)).toEqual(original);

      writeFileSync(original.path, "---\ndescription: [unterminated\n---\nBroken.\n");
      expect(skills().get(id)).toEqual(original);

      writeFileSync(original.path, "---\ndescription: Looks valid\n---not-a-delimiter\nBroken.\n");
      expect(skills().get(id)).toEqual(original);

      writeFileSync(original.path, `---\nname: ${id}\ndescription: "Fixed: reload works"\n---\n${text}`);
      const repaired = skills().get(id);

      expect(repaired?.description).toBe("Fixed: reload works");
      expect(repaired?.content).toContain(text);
    } finally {
      await close?.();
      rmSync(office, { recursive: true, force: true });
    }
  });
}
