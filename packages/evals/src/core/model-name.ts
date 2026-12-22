export function modelLabel(model: string | null) {
  if (!model) {
    return { model, displayName: "Unknown", effort: "unspecified" };
  }
  const [path, effort] = model.split("#");
  const slug = path.slice(path.lastIndexOf("/") + 1);
  const words = slug
    .replace(/^gpt-(\d+(?:\.\d+)?)-(.+)$/, "$2 $1")
    .replace(/^(?:claude|gemini)-/, "")
    .replace(/^([a-z]+)-(\d+)-(\d{1,2})$/, "$1 $2.$3")
    .replace(/^(\d+)-(.+)$/, "$2 $1");
  const name = words
    .split(/[- ]/)
    .map((word) => (word === "glm" ? "GLM" : word.charAt(0).toUpperCase() + word.slice(1)))
    .join(" ");
  return { model, displayName: name, effort: effort ?? "unspecified" };
}
export function modelName(model: string) {
  const { displayName, effort } = modelLabel(model);
  return `${displayName} · ${effort}`;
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
