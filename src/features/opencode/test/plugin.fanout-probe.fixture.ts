import { Effect } from "effect";
import type { Host } from "../../../../packages/fanout/plugin/index.ts";
import { importPlugin, skillEditor, startPlugin } from "../../../../test/support/plugin-office.fixture.ts";

const loaded = await importPlugin<Host>(process.argv[2]);
const registered: Array<string> = [];
const close = await startPlugin(loaded, {
  skill: { transform: edit => Effect.sync(() => {
    edit(skillEditor(info => registered.push(info.path)));
    return { dispose: Effect.void };
  }) },
});
await close();
process.stdout.write(JSON.stringify({ id: loaded.id, paths: registered }));
