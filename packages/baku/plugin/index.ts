import { readFileSync, realpathSync, unwatchFile, watchFile } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { Effect, Queue, Ref, Schema, Stream } from "effect";
import { Plugin, Skill } from "@opencode/plugin/effect";
import type { SkillDomain } from "@opencode/plugin/effect/skill";
import { officeRootOf, readAppliedSettingsAs } from "@office/core/sdk/applied-settings";
import { settingsSchema } from "../settings.ts";

export interface Host {
  readonly skill: Pick<SkillDomain, "transform" | "reload">;
}

class BakuSkillError extends Schema.TaggedError<BakuSkillError>()("BakuSkillError", {
  message: Schema.String,
}) {}

const wslRendering = `## AMD GPU rendering in WSL

Use ba directly. The launcher sets up HIP. For Cycles, pass device: 'GPU' to render calls or set C.scene.cycles.device = 'GPU' and save. Check that the result reports HIP. A CPU scene can still request CPU.

`;

const windowsRendering = `## Windows GPU rendering

For final renders, save the scene with ba.session.save to a .blend file first. Pack external assets or use Blender-relative paths. From WSL use absolute paths:

- Still: \`mise run baku:render scene.blend output.png [frame]\`
- Inclusive PNG sequence: \`mise run baku:render scene.blend frames-dir first last\` writes frame-####.png. Use the scene frame rate when encoding with ffmpeg.

This uses Windows Blender with Cycles HIP. Check the reported GPU and inspect the output. Baku's own render commands run inside WSL.

`;

const readSkill = Effect.fn("baku.readSkill")(function* (path: string, id: "baku" | "style-pack", guidance: string) {
  const text = yield* Effect.try({
    try: () => readFileSync(path, "utf8"),
    catch: error => new BakuSkillError({ message: String(error) }),
  });
  const header = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
  if (!header) {
    return yield* new BakuSkillError({ message: `Missing front matter in ${path}` });
  }
  // Upstream uses plain single-line descriptions containing ": ", which YAML treats as a mapping.
  const yaml = header[1].replace(/^description: ([A-Za-z].*)$/m, (_, value: string) => `description: ${JSON.stringify(value)}`);
  const meta = yield* Effect.try({
    try: () => Bun.YAML.parse(yaml),
    catch: error => new BakuSkillError({ message: `${path}: ${error}` }),
  });
  const { description } = yield* Schema.decodeUnknownEffect(Schema.Struct({ description: Schema.String }))(meta);
  return yield* Schema.decodeUnknownEffect(Skill.Info)({
    id, name: id, description, path, content: guidance + text.slice(header[0].length),
  });
});

export default Plugin.define({
  id: "baku",
  effect: (ctx: Host) => Effect.gen(function* () {
    // Sync can load the plugin before office up installs Baku.
    const data = process.env.XDG_DATA_HOME || join(homedir(), ".local/share");
    const path = join(data, "baku/current/skills/baku/SKILL.md");
    const office = yield* Effect.orDie(officeRootOf(import.meta.dirname));
    const settings = yield* Effect.orDie(readAppliedSettingsAs(office, "baku", settingsSchema));
    const guidance = (settings.wsl_hip ? wslRendering : "") + (settings.windows_blender ? windowsRendering : "");
    const pack = join(office, ".office/data/baku/style-pack");
    const stylePath = join(pack, "SKILL.md");
    const last = yield* Ref.make<Array<Skill.Info>>([]);
    const refresh = Effect.gen(function* () {
      const baku = yield* readSkill(path, "baku", guidance);
      const matches = yield* Effect.try({
        try: () => basename(realpathSync(join(data, "baku/current"))) === readFileSync(join(pack, ".version"), "utf8").trim(),
        catch: error => new BakuSkillError({ message: String(error) }),
      }).pipe(Effect.catch(error => Effect.as(Effect.logError(error.message), false)));
      const skills = [baku];
      if (matches) {
        const style = yield* readSkill(stylePath, "style-pack", "").pipe(
          Effect.catch(error => Effect.as(Effect.logError(`style-pack: ${error.message}`), undefined)),
        );
        if (style) {
          skills.push(style);
        }
      }
      yield* Ref.set(last, skills);
    }).pipe(Effect.catch(error => Effect.logError(`baku: ${error.message}`)));
    yield* refresh;
    yield* ctx.skill.transform(editor => {
      for (const skill of Ref.getUnsafe(last)) {
        editor.add(skill);
      }
    });
    yield* Stream.callback<void>(queue => {
      const changed = () => { Queue.offerUnsafe(queue, undefined); };
      return Effect.forEach([path, stylePath], file => Effect.acquireRelease(
        Effect.sync(() => watchFile(file, { persistent: false }, changed)),
        () => Effect.sync(() => unwatchFile(file, changed)),
      ), { discard: true });
    }).pipe(
      Stream.runForEach(() => refresh.pipe(Effect.andThen(ctx.skill.reload()))),
      Effect.forkScoped({ startImmediately: true }),
    );
  }),
});
