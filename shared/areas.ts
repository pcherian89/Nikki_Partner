/** Your six areas. Shared by the server and the app so both use the same ids and names. */
export const AREAS = [
  { id: "sutherland", name: "Sutherland", short: "Sutherland" },
  { id: "srtsu", name: "LiveInSports / SRTSU", short: "SRTSU" },
  { id: "revivo", name: "Revivo", short: "Revivo" },
  { id: "avagama", name: "Avagama", short: "Avagama" },
  { id: "fitness", name: "Fitness coaching", short: "Fitness" },
  { id: "personal", name: "Personal", short: "Personal" },
] as const;
export type AreaId = (typeof AREAS)[number]["id"];
export const isArea = (x: string | null | undefined): x is AreaId => !!x && AREAS.some((a) => a.id === x);
