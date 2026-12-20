export function modelName(model: string) {
  const [path, effort] = model.split("#");
  const slug = path.slice(path.lastIndexOf("/") + 1);
  const words = slug
    .replace(/^gpt-(\d+(?:\.\d+)?)-(.+)$/, "$2 $1")
    .replace(/^(?:claude|gemini)-/, "")
    .replace(/^(\d+)-(.+)$/, "$2 $1");
  const name = words
    .split(/[- ]/)
    .map((word) => (word === "glm" ? "GLM" : word.charAt(0).toUpperCase() + word.slice(1)))
    .join(" ");
  return `${name} · ${effort ?? "unspecified"}`;
}

export function modelIdentity(model: string) {
  return { model, displayName: modelName(model) };
}

export function providerName(id: string) {
  switch (id) {
    case "opencode-go":
      return "OpenCode Go";
    case "claude-agent":
      return "Claude";
    case "openai":
      return "ChatGPT";
    default:
      return id
        .replace(/-plan$/, "")
        .split("-")
        .map((word) => (word === "ai" ? "AI" : word.charAt(0).toUpperCase() + word.slice(1)))
        .join(" ");
  }
}
