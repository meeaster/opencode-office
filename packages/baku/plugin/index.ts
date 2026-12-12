import { readFileSync, unwatchFile, watchFile } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Effect, Option, Queue, Ref, Schema, Stream } from "effect";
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

const windowsRendering = `## Windows GPU rendering

For final renders, save the scene with ba.session.save to a .blend file first. Pack external assets or use Blender-relative paths. From WSL use absolute paths:

- Still: \`mise run baku:render scene.blend output.png [frame]\`
- Inclusive PNG sequence: \`mise run baku:render scene.blend frames-dir first last\` writes frame-####.png. Use the scene frame rate when encoding with ffmpeg.

This uses Windows Blender with Cycles HIP. Check the reported GPU and inspect the output. Baku's own render commands run inside WSL.

`;

const readSkill = Effect.fn("baku.readSkill")(function* (path: string, windows: boolean) {
  const text = yield* Effect.try({
    try: () => readFileSync(path, "utf8"),
    catch: error => new BakuSkillError({ message: String(error) }),
  });
  const header = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
  if (!header) {
    return yield* new BakuSkillError({ message: `Missing front matter in ${path}` });
  }
  const meta = yield* Effect.try({
    try: () => Bun.YAML.parse(header[1]),
    catch: error => new BakuSkillError({ message: `${path}: ${error}` }),
  });
  const { description } = yield* Schema.decodeUnknownEffect(Schema.Struct({ description: Schema.String }))(meta);
  return yield* Schema.decodeUnknownEffect(Skill.Info)({
    id: "baku", name: "baku", description, path, content: (windows ? windowsRendering : "") + text.slice(header[0].length),
  });
});

export default Plugin.define({
  id: "baku",
  effect: (ctx: Host) => Effect.gen(function* () {
    // Sync can load the plugin before office up installs Baku.
    const data = process.env.XDG_DATA_HOME || join(homedir(), ".local/share");
    const path = join(data, "baku/current/skills/baku/SKILL.md");
    const last = yield* Ref.make(Option.none<Skill.Info>());
    const office = yield* Effect.orDie(officeRootOf(import.meta.dirname));
    const settings = yield* Effect.orDie(readAppliedSettingsAs(office, "baku", settingsSchema));
    const refresh = readSkill(path, Boolean(settings.windows_blender)).pipe(
      Effect.flatMap(value => Ref.set(last, Option.some(value))),
      Effect.catch(error => Effect.logError(`baku: ${error.message}`)),
    );
    yield* refresh;
    yield* ctx.skill.transform(editor => {
      const skill = Ref.getUnsafe(last);
      if (Option.isSome(skill)) {
        editor.add(skill.value);
      }
    });
    yield* Stream.callback<void>(queue => {
      const changed = () => { Queue.offerUnsafe(queue, undefined); };
      return Effect.acquireRelease(
        Effect.sync(() => watchFile(path, { persistent: false }, changed)),
        () => Effect.sync(() => unwatchFile(path, changed)),
      );
    }).pipe(
      Stream.runForEach(() => refresh.pipe(Effect.andThen(ctx.skill.reload()))),
      Effect.forkScoped({ startImmediately: true }),
    );
  }),
});
