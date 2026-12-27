/**
 * The tab layout (design review, 27 Dec): sections at the bottom on phones and on top on laptops (Home, Tasks,
 * Nikki, Plans, Money), with sub-tabs at the top of each section. Pothen chose it on 27 Dec: on by default; the old
 * layout stays reachable with /?layout=classic (remembered; /?layout=tabs switches back).
 */
const KEY = "nikki.layout";
export function tabsLayout(): boolean {
  try {
    const q = new URLSearchParams(location.search).get("layout");
    if (q === "tabs" || q === "classic") localStorage.setItem(KEY, q);
    return localStorage.getItem(KEY) !== "classic";
  } catch {
    return true;
  }
}
export const TABS = tabsLayout();

export type Section = "home" | "tasks" | "nikki" | "plans" | "money";
export const SECTION_EVENT = "nikki:section";
/** Opens a section (and a sub-tab or plan inside it) from anywhere: Home's cards, notifications, chat links. */
export function openSection(section: Section, sub?: string) {
  window.dispatchEvent(new CustomEvent(SECTION_EVENT, { detail: { section, sub } }));
}
