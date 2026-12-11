import { useSyncExternalStore } from "react";

/**
 * Which area Today is focused on (null = all areas, "none" = items with no area yet), and a copy of where each item
 * belongs, kept in step by Today. Not remembered between visits: Today opens showing everything.
 */
let area: string | null = null;
let map: Record<string, string> = {};
const subs = new Set<() => void>();
const subscribe = (f: () => void) => {
  subs.add(f);
  return () => subs.delete(f);
};
export const setAreaFilter = (a: string | null) => {
  area = a;
  subs.forEach((f) => f());
};
export const syncItemAreas = (m: Record<string, string> | undefined) => {
  map = m ?? {};
};

/** `show(["task:abc"])`: is this item in the area Today is focused on? Pass every id the item is known by. */
export function useAreaFilter() {
  const a = useSyncExternalStore(subscribe, () => area);
  return {
    area: a,
    // "none" in the map means you chose No area for that item.
    show: (ids: string[]) => !a || (a === "none" ? !ids.some((id) => map[id] && map[id] !== "none") : ids.some((id) => map[id] === a)),
  };
}
