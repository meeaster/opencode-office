import { Package } from "@office/core/sdk";

export default Package.access((settings) => {
  const sources = Array.isArray(settings.sources) ? settings.sources : [];

  return sources.flatMap((source, index) => {
    if (typeof source !== "object" || source === null || Array.isArray(source)) {
      return [];
    }
    const { repo, id } = source;

    return typeof repo === "string" ? [{ name: typeof id === "string" ? id : `source ${index + 1}`, url: repo, access: "read" as const }] : [];
  });
});
