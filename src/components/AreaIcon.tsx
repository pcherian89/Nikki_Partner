import type { ReactNode } from "react";
/** One simple line icon per area (same style as the rest of Nikki). */
const PATHS: Record<string, ReactNode> = {
  sutherland: (<><rect x="3" y="7" width="18" height="13" rx="2" /><path d="M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2M3 13h18" /></>),
  srtsu: (<><rect x="2" y="5" width="20" height="14" rx="7" /><rect x="5.5" y="8.5" width="13" height="7" rx="3.5" /><path d="M12 5v3.5M12 15.5V19" /></>),
  revivo: <path d="M2 12h5l2.5-6 4 12 2.5-6H22" />,
  avagama: (<><path d="M12 5c2 2 3 4.5 3 7s-1 4.5-3 6c-2-1.500-3-3.500-3-6s1-5 3-7z" /><path d="M9 14c-2.500 0-5-1-6.500-3 .5 4 3 7 7 7.500M15 14c2.500 0 5-1 6.500-3-.5 4-3 7-7 7.500" /></>),
  fitness: <path d="M6.5 6.5v11M17.5 6.5v11M3.5 9v6M20.5 9v6M6.5 12h11" />,
  personal: <path d="M4 11l8-7 8 7M6 10v10h12V10M10 20v-5h4v5" />,
  none: (<><circle cx="12" cy="12" r="8" strokeDasharray="3 3" /><path d="M12 9v6M9 12h6" /></>),
};
export function AreaIcon({ id, size = 22 }: { id: string; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {PATHS[id] ?? PATHS.none}
    </svg>
  );
}
