/**
 * The release's own page on its tracker/site, when the indexer gave us one
 * worth opening. Indexers stuff all kinds of things into `infoUrl` — magnets,
 * download endpoints, empty strings, relative paths — so only an absolute
 * http(s) URL counts as a page the user can go look at. Returns the
 * normalized URL, or null when there is no page to link to.
 */
export function releasePageUrl(infoUrl: unknown): string | null {
  if (typeof infoUrl !== "string") return null;
  const trimmed = infoUrl.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    return url.protocol === "http:" || url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}
