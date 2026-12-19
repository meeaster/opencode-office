export function modelName(model: string) {
  const [path, effort] = model.split("#");
  const slug = path.slice(path.lastIndexOf("/") + 1);
  const words = slug
    .replace(/^gpt-(\d+(?:\.\d+)?)-(.+)$/, "$2 $1")
    .replace(/^(?:claude|gemini)-/, "")
    .replace(/^(\d+)-(.+)$/, "$2 $1");
  const name = words
    .split(/[- ]/)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
  return effort ? `${name} · ${effort}` : name;
}
