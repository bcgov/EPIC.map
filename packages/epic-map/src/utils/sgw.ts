/**
 * DataBC's SiteMinder-protected GeoServer gateway (SGW).
 *
 * Restricted warehouse layers are read from it in the browser with the user's
 * own SiteMinder session cookie. Requests to it carry no headers at all: the
 * gateway refuses CORS preflights, and a custom header would trigger one.
 */

/** The host's SGW root as a comparable prefix, or null when it is absent or unusable. */
export const normaliseSgwRoot = (url?: string | null): string | null => {
  if (!url) return null;
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return null;
  }
  // The session cookie must never go anywhere but an https gateway path.
  if (parsed.protocol !== "https:" || parsed.search || parsed.hash) return null;
  if (parsed.username || parsed.password) return null;
  return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, "");
};
