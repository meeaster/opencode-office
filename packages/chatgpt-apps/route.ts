/**
 * Which clients get the selected connectors. `opencode_mcp` defaults to the opposite of the Executor route.
 */
export function routes(settings: { readonly executor_app?: boolean; readonly opencode_mcp?: boolean }) {
  const executor = settings.executor_app ?? false;

  return { executor, direct: settings.opencode_mcp ?? !executor };
}
