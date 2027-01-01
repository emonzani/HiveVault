/**
 * What the browser keeps of a user (localStorage) and must not stay when the session ends: the next
 * person at the same browser may have a lower clearance. Open tabs hold page titles and searches,
 * open folders hold folder names. Favorites stay as page ids only; the titles come from the server
 * at the next login. Theme, panels and dashboard layout say nothing of the content.
 */
const CONTENT = ["cb-workspace-", "cb-open-"];
export const FAVORITES = "cb-favorites-";

/** The page ids of stored favorites. Older versions stored the titles too. */
export function favoriteIds(raw: string | null): string[] {
  try {
    const v = JSON.parse(raw ?? "[]") as unknown;
    if (!Array.isArray(v)) return [];
    return [...new Set(v.map((x) => (typeof x === "string" ? x : (x as { id?: unknown } | null)?.id)).filter((x): x is string => typeof x === "string"))];
  } catch {
    return [];
  }
}

export function clearUserData(): void {
  try {
    for (const k of Object.keys(localStorage)) {
      if (CONTENT.some((p) => k.startsWith(p))) localStorage.removeItem(k);
      else if (k.startsWith(FAVORITES)) localStorage.setItem(k, JSON.stringify(favoriteIds(localStorage.getItem(k))));
    }
  } catch {
    /* storage unavailable: nothing was kept */
  }
}
