import { defineApp, defineProvider, object, secrets, string, toolAnnotations, withApprovals } from "apps";
import { mcpHealth, mcpRouter } from "apps/mcp";
import { always } from "apps/operations/approval";
import { settings } from "./package.js";

const host = `host.docker.internal:${settings.bridge_port}`;
const url = `http://${host}/mcp`;
const endpoint = (account: { fields: { key: string } }) => ({ url, headers: { Authorization: `Bearer ${account.fields.key}` } });

const bridge = defineProvider({
  name: "ChatGPT connector bridge",
  hosts: [host],
  auth: {
    key: secrets({
      label: "Host bridge key",
      guide: "Enter the office package secret `CHATGPT_APPS_BRIDGE_KEY`. See the chatgpt-apps package README for the clipboard command.",
      fields: object({ key: string({ title: "Bridge key", minLength: 1 }) }),
    }),
  },
  health: check => mcpHealth(check, endpoint(check.account)),
});

export default defineApp({ app: { accounts: { bridge } } }, async ctx => {
  const account = ctx.app.accounts.bridge;
  const tools = await mcpRouter({ ...endpoint(account), account, cache: ctx.cache, signal: ctx.signal });

  return { tools: withApprovals(tools, tool => toolAnnotations(tool)?.readOnlyHint === true ? undefined : always()) };
});
