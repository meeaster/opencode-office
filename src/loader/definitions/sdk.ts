/** `module`'s default export, when `made` says the SDK made it. */
export function sdkDefault<T>(module: unknown, made: (value: unknown) => value is T): T | undefined {
  if ((typeof module !== "object" && typeof module !== "function") || module === null || !("default" in module)) {
    return undefined;
  }
  const exported = module.default;

  return made(exported) ? exported : undefined;
}
