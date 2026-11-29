export function ports() {
  return {
    executor: process.env.EXECUTOR_PORT ?? "41440",
  };
}
