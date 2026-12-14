// Discovers maintained articles and registers this package's authoring skill. Legacy free-form
// articles stay discoverable until the office explicitly migrates them. No knowledge is written.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, relative, sep } from "node:path";
import { Effect, Option, Ref, Result, Schema } from "effect";
import { Plugin, Skill } from "@opencode/plugin/effect";
import type { SkillDomain } from "@opencode/plugin/effect/skill";
import type { SessionDomain } from "@opencode/plugin/effect/session";
import type { MaintenanceHost } from "./maintenance.ts";
import { startMaintenance } from "./maintenance.ts";
import { officeRootOf, packageFolderOf } from "@office/core/sdk/applied-settings";

class KnowledgeFileError extends Schema.TaggedError<KnowledgeFileError>()("KnowledgeFileError", {
  path: Schema.String,
  message: Schema.String,
}) {}

const frontMatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

const FrontMatter = Schema.Struct({
  description: Schema.String.check(Schema.makeFilter(text => text.trim() !== "")),
});

const decodeFrontMatter = Schema.decodeUnknownResult(FrontMatter);

const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

// Bun's parser, not effect/encoding's Yaml: that one drops a folded description's final newline
// and refuses front matter with a repeated key, which Bun reads.
function description(header: string): string | undefined {
  return Result.getOrUndefined(Result.try(() => Bun.YAML.parse(header)).pipe(Result.flatMap(decodeFrontMatter), Result.map(meta => meta.description)));
}

const readText = Effect.fn("knowledge.readText")(function* (path: string) {
  return yield* Effect.try({ try: () => readFileSync(path, "utf8"), catch: error => new KnowledgeFileError({ path, message: errorMessage(error) }) });
});

/** The knowledge-base skill as OpenCode registers it, from the installed package's SKILL.md. */
const readSkill = Effect.fn("knowledge.readSkill")(function* (path: string) {
  const text = yield* readText(path);
  const header = frontMatter.exec(text);
  const about = header ? description(header[1]) : undefined;

  if (!header || about === undefined) {
    return yield* new KnowledgeFileError({ path, message: `${path} needs front matter with a description` });
  }

  return yield* Schema.decodeUnknownEffect(Skill.Info)({ id: "knowledge-base", name: "knowledge-base", description: about, path, content: text.slice(header[0].length) }).pipe(
    Effect.mapError(error => new KnowledgeFileError({ path, message: error.message })),
  );
});

/** The session text: every article under `knowledge`, with its description, and the legacy files beside them. */
const listing = Effect.fn("knowledge.listing")(function* (office: string, knowledge: string) {
  const articles: Array<string> = [];
  const legacy: Array<string> = [];
  const paths = yield* Effect.try({
    try: () => existsSync(knowledge) ? readdirSync(knowledge, { recursive: true, encoding: "utf8" }).sort() : [],
    catch: error => new KnowledgeFileError({ path: knowledge, message: errorMessage(error) }),
  });

  for (const path of paths) {
    const parts = path.split(sep);

    if (!path.endsWith(".md") || ["README.md", "AGENTS.md", "origins.md"].includes(basename(path))) {
      continue;
    }

    if (parts.some((part) => part.startsWith(".")) || ["references", "sources", "evidence"].includes(parts[0])) {
      continue;
    }

    // Legacy files with invalid front matter are still listed by path.
    const header = frontMatter.exec(yield* readText(join(knowledge, path)));
    const about = header ? description(header[1]) : undefined;
    const location = relative(office, join(knowledge, path));
    const line = about === undefined ? `- \`${location}\`` : `- \`${location}\`: ${about}`;

    if (parts[0] === "articles") {
      articles.push(line);
    } else {
      legacy.push(line);
    }
  }

  return [
    "# Knowledge",
    "",
    "Before researching or assuming how something works, read matching articles and relevant linked articles. A lookup needs no skill. Cite sections used. For provenance or dates, see `knowledge/references/<subject>.md`. Consult sources or evidence for gaps and verification; verify current state against the authoritative system.",
    "",
    "Suggest specific updates that save future research, preferably to existing articles. Flag stale claims rather than refreshing them. Write, capture or re-check only on request or explicit assignment. Only explicitly enabled daily maintenance is a standing assignment.",
    "",
    "Before changing this knowledge base, load `knowledge-base` and read `knowledge/AGENTS.md` if present. “Save this” preserves sources or evidence; “write this up” synthesizes articles.",
    "",
    ...(articles.length > 0 ? articles : ["No articles yet."]),
    ...(legacy.length > 0 ? ["", "## Legacy articles", "", "These remain readable. Conversion to articles/ with provenance requires an explicit migration; sync does not move or rewrite them.", "", ...legacy] : []),
  ].join("\n");
});

/** The host domains and methods this plugin calls: OpenCode passes the whole `Plugin.Context`, a test only these. */
export interface Host extends MaintenanceHost {
  readonly skill: Pick<SkillDomain, "transform">;
  readonly session: MaintenanceHost["session"] & Pick<SessionDomain, "hook"> & { readonly instructions: { readonly entry: Pick<SessionDomain["instructions"]["entry"], "put"> } };
}

export default Plugin.define({
  id: "knowledge",
  effect: (ctx: Host) => Effect.gen(function* () {
    const folder = yield* Effect.orDie(packageFolderOf(import.meta.dirname, "knowledge"));
    const office = yield* Effect.orDie(officeRootOf(import.meta.dirname));
    yield* startMaintenance(ctx, office, folder);
    const knowledge = join(office, "knowledge");
    const path = join(folder, "skills/knowledge-base/SKILL.md");
    const last = yield* Ref.make(Option.none<Skill.Info>());
    // OpenCode calls a transform synchronously; its reads run there, logging through OpenCode's logger.
    const run = Effect.runSyncWith(yield* Effect.context<never>());

    yield* ctx.skill.transform(editor => {
      const skill = run(readSkill(path).pipe(
        Effect.flatMap(skill => Ref.set(last, Option.some(skill))),
        Effect.catch(error => Effect.logError(`knowledge plugin: cannot read knowledge-base: ${error.message}`)),
        Effect.andThen(Ref.get(last)),
      ));

      if (Option.isSome(skill)) {
        editor.add(skill.value);
      }
    });

    // The text last attached to each session, so an unchanged list isn't announced again.
    const attached = new Map<string, string>();

    yield* ctx.session.hook("prompt", ({ sessionID }) => listing(office, knowledge).pipe(
      Effect.flatMap(text => attached.get(sessionID) === text
        ? Effect.void
        : ctx.session.instructions.entry.put({ sessionID, key: "knowledge", value: text }).pipe(Effect.andThen(Effect.sync(() => attached.set(sessionID, text))))),
      Effect.catch(error => Effect.logError(`knowledge plugin: cannot list knowledge: ${errorMessage(error)}`)),
    ));
  }),
});
