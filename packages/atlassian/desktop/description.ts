import { Predicate } from "effect";

interface Node {
  type: string;
  text?: string;
  href?: string;
  marks?: Array<string>;
  content?: Array<Node>;
  level?: number;
  order?: number;
  done?: boolean;
}

function link(value: unknown) {
  if (typeof value !== "string" || value.length > 4096 || !/^https:\/\/[^\s\\]+$/i.test(value)) {
    return;
  }
  const url = URL.parse(value);
  return url && !url.username && !url.password ? url.href : undefined;
}

// Keep the ADF tree, but not account IDs, media credentials or arbitrary extension data.
export function description(value: unknown): Array<Node> {
  let remaining = 4096;
  let chars = 64_000;
  let clipped = false;
  function children(values: ReadonlyArray<unknown>, depth: number): Array<Node> {
    const result: Array<Node> = [];
    for (const item of values) {
      if (depth > 20 || --remaining < 0 || chars <= 0) {
        clipped = true;
        break;
      }
      if (!Predicate.isObject(item) || typeof item.type !== "string") {
        continue;
      }
      const attrs = Predicate.isObject(item.attrs) ? item.attrs : {};
      const node: Node = { type: item.type };
      if (item.type === "heading") {
        node.level = Number.isSafeInteger(attrs.level) ? Number(attrs.level) : 1;
      }
      if (item.type === "orderedList" && Number.isSafeInteger(attrs.order)) {
        node.order = Number(attrs.order);
      }
      if (item.type === "taskItem") {
        node.done = attrs.state === "DONE";
      }
      if (item.type === "inlineCard" || item.type === "blockCard") {
        node.href = link(attrs.url);
      }
      const text = [item.text, attrs.text, attrs.shortName, attrs.alt, attrs.title, node.href]
        .find((s): s is string => typeof s === "string");
      if (text) {
        node.text = text.slice(0, chars);
        if (node.text.length < text.length) {
          node.text = node.text.replace(/[\uD800-\uDBFF]$/, "");
          clipped = true;
        }
        chars -= text.length;
      }
      if (Array.isArray(item.marks)) {
        for (const mark of item.marks) {
          if (!Predicate.isObject(mark)) {
            continue;
          }
          if (mark.type === "link" && Predicate.isObject(mark.attrs)) {
            node.href = link(mark.attrs.href);
          }
          if (typeof mark.type === "string" && ["strong", "em", "code", "underline", "strike"].includes(mark.type)) {
            (node.marks ??= []).push(mark.type);
          }
        }
      }
      if (Array.isArray(item.content)) {
        node.content = children(item.content, depth + 1);
      }
      result.push(node);
    }
    return result;
  }
  const blocks = typeof value === "string" && value
    ? children([{ type: "paragraph", content: [{ type: "text", text: value }] }], 0)
    : Predicate.isObject(value) && Array.isArray(value.content) ? children(value.content, 0) : [];
  if (clipped) {
    blocks.push({ type: "truncated" });
  }
  return blocks;
}
