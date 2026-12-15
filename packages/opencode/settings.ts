import { Effect, Schema } from "effect";

const reserved = new Set(["PATH", "HOME", "SHELL", "ENV", "BASH_ENV", "ZDOTDIR", "IFS", "TMPDIR", "OPENCODE_PASSWORD", "OPENCODE_SERVER_PASSWORD", "OPENCODE_PTY_HANDOFF", "OPENCODE_DISABLE_AUTOUPDATE"]);
const Variable = Schema.String.check(
  Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]*$/),
  Schema.makeFilter(key => !reserved.has(key) && !/^(OFFICE_|XDG_|SOPS_|LD_)/.test(key), { message: "is reserved for server startup" }),
);

const Server = Schema.Struct({
  url: Schema.String.check(Schema.makeFilter(value => {
    const url = URL.parse(value);

    return url !== null && url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) && url.href === `${url.origin}/`;
  }, { message: "a managed server needs a loopback HTTP origin, such as http://127.0.0.1:49374" })),
  listen_host: Schema.optionalKey(Schema.Literal("0.0.0.0")),
  env_commands: Schema.optionalKey(Schema.Record(Variable, Schema.NonEmptyString)),
}).check(Schema.makeFilter(host => host.listen_host === undefined || new URL(host.url).hostname !== "[::1]" || { path: ["url"], issue: "an IPv4 listener needs an IPv4 loopback URL" }));

const Plugin = Schema.Struct({
  name: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]*$/), Schema.makeFilter(name => name !== "office", { message: "is one of the tool's own plugins" })),
  repo: Schema.NonEmptyString,
  ref: Schema.optionalKey(Schema.NonEmptyString),
});

export const Settings = Schema.Struct({
  executor_app: Schema.Boolean.annotate({
    description: "Offer the OpenCode app to Executor to start sessions on the office's server and read their replies",
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  ignore_claude_synced_skills: Schema.Boolean.annotate({
    description: "Whether the office's sessions leave out the skills in ~/.claude/skills/synced, the folder the Claude desktop app syncs account skills into. On unless an office sets it to false; other skills under ~/.claude/skills still load either way",
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  ignore_skill_folders: Schema.Array(Schema.String.check(Schema.isMinLength(1))).check(Schema.isUnique()).annotate({
    description: "More folders outside the office whose skills its sessions don't get, while other skills beside them still load. They add to the folder ignore_claude_synced_skills covers. Each is an absolute path, one starting with ~ (the home of the server the sessions run on), or one relative to the office root. Every skill found in them is removed from the office's sessions, including one added later",
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  server: Schema.optionalKey(Server),
  windows_desktop: Schema.optionalKey(Schema.Boolean.annotate({ description: "On WSL, office up installs OpenCode's desktop app for the Windows user when it is missing, and office check warns until it is there; the app then updates itself" })),
  plugins: Schema.Array(Plugin).check(Schema.makeFilter(items => new Set(items.map(item => item.name)).size === items.length, { message: "lists a plugin name twice" }))
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
});
