/**
 * Tiny, dependency-free HTML attribute extraction. We only ever need a couple
 * of attributes from Rails pages (CSRF meta tag, hidden form inputs), so a full
 * DOM parser would be overkill. Attribute order and quoting style don't matter.
 */

function parseAttributes(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const m of tag.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)) {
    attrs[m[1]!.toLowerCase()] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? "");
  }
  return attrs;
}

function tags(html: string, tagName: string): Record<string, string>[] {
  return [...html.matchAll(new RegExp(`<${tagName}\\b[^>]*>`, "gi"))].map((m) => parseAttributes(m[0]));
}

function decodeEntities(s: string): string {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#x2F;|&#47;/g, "/")
    .replace(/&amp;/g, "&");
}

/** `<meta name="csrf-token" content="…">` → content */
export function metaContent(html: string, name: string): string | undefined {
  return tags(html, "meta").find((a) => a.name === name)?.content;
}

/** `<input type="hidden" name="authenticity_token" value="…">` → value (first match) */
export function inputValue(html: string, name: string): string | undefined {
  return tags(html, "input").find((a) => a.name === name)?.value;
}
