/** Your six areas. Shared by the server and the app so both use the same ids and names. */
export const AREAS = [
  { id: "sutherland", name: "Sutherland", short: "Sutherland" },
  { id: "srtsu", name: "LiveInSports / SRTSU", short: "SRTSU" },
  { id: "revivo", name: "Revivo", short: "Revivo" },
  { id: "avagama", name: "Avagama", short: "Avagama" },
  { id: "fitness", name: "Coaching", short: "Coaching" },
  { id: "personal", name: "Personal", short: "Personal" },
] as const;
export type AreaId = (typeof AREAS)[number]["id"];
export const isArea = (x: string | null | undefined): x is AreaId => !!x && AREAS.some((a) => a.id === x);

/**
 * The area your own words name: "Sutherland KT meeting" is Sutherland, "SRTSU meeting" is LiveInSports / SRTSU. Only
 * these unmistakable names count (never "fitness" alone or "personal", which are ordinary words; a fitness class may be yours to teach or to attend), and only when exactly one
 * area is named. This reads what you wrote; it is not a guess. An area you set with a tap always wins.
 */
const NAMED: [AreaId, RegExp][] = [
  ["sutherland", /\bsutherland\b/i],
  ["srtsu", /\b(?:srtsu|live ?in ?sports)\b/i],
  ["revivo", /\brevivo\b/i],
  ["avagama", /\bavagama\b/i],
  // Only the word "coaching" itself. Whether a fitness class is one you take (Coaching) or attend (Personal) is for Nikki to understand, not a word match.
  ["fitness", /\bcoaching\b/i],
];
export function areaInWords(text: string | null | undefined): AreaId | null {
  if (!text) return null;
  const hits = NAMED.filter(([, re]) => re.test(text)).map(([id]) => id);
  return hits.length === 1 ? hits[0] : null;
}
