const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u;

/** Generated pages carry JSON frontmatter. Older pages may use simple YAML. */
export function pageFields(markdown: string): {
  title?: string;
  description?: string;
  language?: string;
} {
  const raw = FRONTMATTER.exec(markdown)?.[1];
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const { title, description, language } = parsed as Record<
        string,
        unknown
      >;
      return {
        ...(typeof language === "string" ? { language } : {}),
        ...(typeof title === "string" ? { title } : {}),
        ...(typeof description === "string" ? { description } : {}),
      };
    }
  } catch {
    // YAML frontmatter: read the plain fields.
  }
  const field = (name: string) =>
    new RegExp(`^${name}:[ \\t]*(.*)$`, "mu")
      .exec(raw)?.[1]
      ?.trim()
      .replace(/^(["'])(.*)\1$/u, "$2");
  const language = field("language");
  const title = field("title");
  const description = field("description");
  return {
    ...(language ? { language } : {}),
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
  };
}
