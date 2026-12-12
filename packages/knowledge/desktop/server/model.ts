import { dirname, join } from "node:path";
import { Result, Schema } from "effect";

export function category(path: string) {
  const first = path.split("/")[0];
  return first === "sources" ? "Source" : first === "evidence" ? "Evidence" : first === "references" ? "References" : "Article";
}

export function allowed(path: string) {
  return path.endsWith(".md") && !path.includes("\\") && !path.includes("\0")
    && path.split("/").every(part => part && !part.startsWith("."))
    && !["README.md", "AGENTS.md", "origins.md"].includes(path.split("/").at(-1) ?? "");
}

function destination(path: string, href: string) {
  const file = Result.getOrUndefined(Result.try(() => decodeURIComponent(href.split(/[?#]/)[0])));
  if (!file || /^(?:\/|[a-z]+:)/i.test(file)) {
    return;
  }
  const target = join(dirname(path), file);
  return allowed(target) ? target : undefined;
}

function links(path: string, body: string) {
  const targets = new Set<string>();
  Bun.markdown.render(body, {
    link: (label, { href }) => {
      const target = destination(path, href);
      if (target && target !== path) {
        targets.add(target);
      }
      return label;
    },
  });
  return [...targets];
}

export function references(path: string, body: string) {
  return body.replaceAll("\r\n", "\n").replace(/^# References[^\n]*(?:\n|$)/, "").split("\n").filter(line => line.trim()).map(line => {
    const parts = line.replace(/^[-*] /, "").split(/ · (?=supports:|via )/);
    const supports = parts.find(part => part.startsWith("supports:"))?.slice(9).split(";").map(s => s.trim()) ?? [];
    const via = parts.find(part => part.startsWith("via "));
    const direct = parts[0].startsWith("[");
    const locator = /^`[^`]+`/.test(parts[0]);
    const entry = /^[-*] /.test(line) && (direct || locator);
    const file = entry ? links(path, direct ? parts[0] : via ?? "")[0] : undefined;
    const target = file && ["Source", "Evidence"].includes(category(file)) ? file : undefined;
    return { line, supports, target, entry, locator };
  });
}

const metadata = Schema.decodeUnknownResult(Schema.Record(Schema.String, Schema.Unknown));

export function parse(path: string, raw: string, indexOnly = false) {
  const type = category(path);
  const text = raw.replaceAll("\r\n", "\n");
  const header = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(text);
  const meta = Result.getOrUndefined(Result.try(() => Bun.YAML.parse(header?.[1] ?? "")).pipe(Result.flatMap(metadata)));
  const field = (key: string) => typeof meta?.[key] === "string" ? meta[key].trim() : "";
  const date = field(type === "Source" ? "occurred" : type === "Evidence" ? "observed" : "updated");
  const body = text.slice(header?.[0].length ?? 0).trimEnd();
  const provenance = type === "Article" ? /^Provenance:\s*\[[^\]]+\]\(([^)]+)\)\s*$/m.exec(body) : null;
  const refs = provenance && body.endsWith(provenance[0]) ? destination(path, provenance[1]) : undefined;
  const refPath = refs?.startsWith("references/") ? refs : undefined;
  const content = refPath && provenance ? body.slice(0, provenance.index).trimEnd() : body;
  let section = { heading: "", body: "" };
  const sections = [section];
  let title = "";
  let fence = "";
  let origins = 0;
  const summary = indexOnly && type !== "Article";
  for (const line of content.split("\n")) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker && !fence) {
      fence = marker;
    } else if (marker?.startsWith(fence) && line.trim() === marker) {
      fence = "";
    }
    const heading = !fence && /^(#{1,6})\s+(.+)$/.exec(line);
    if (heading && !title) {
      title = heading[2].trim();
      if (summary && type === "Source") {
        break;
      }
      continue;
    }
    if (heading) {
      section = { heading: heading[2].trim(), body: "" };
      if (!summary) {
        sections.push(section);
      }
      continue;
    }
    if (!fence && section.heading === "Origins" && /^\d+\.\s+/.test(line)) {
      origins++;
    }
    if (!summary) {
      section.body += `${line}\n`;
    }
  }
  return {
    path, type, title: title || path, description: field("description"), date, kind: field("kind"), origins,
    legacy: type === "Article" && !path.startsWith("articles/"), refPath, sections,
    links: type === "Article" ? links(path, content) : [],
  };
}
