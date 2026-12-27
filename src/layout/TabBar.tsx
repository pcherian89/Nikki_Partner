import type { ReactElement } from "react";
import { Avatar } from "../components/Avatar";
import type { Section } from "./flag";

/** Line icons, 24px, drawn in currentColor so the active tab lights up in lime. */
const ICON: Record<Exclude<Section, "nikki">, ReactElement> = {
  home: <path d="M4 11.5 12 5l8 6.5V19a1 1 0 0 1-1 1h-4.5v-5h-5v5H5a1 1 0 0 1-1-1z" />,
  tasks: (
    <>
      <path d="m4.5 7 1.8 1.8L9.5 5.5" />
      <path d="m4.5 13.5 1.8 1.8 3.2-3.3" />
      <path d="M12.5 7.5H20M12.5 14H20M5 19.5h15" />
    </>
  ),
  plans: (
    <>
      <path d="M6 20V4.5" />
      <path d="M6 5h10.5l-2 3.5 2 3.5H6" />
    </>
  ),
  money: (
    <>
      <path d="M7.5 5.5h9M7.5 9.5h9" />
      <path d="M10 5.5c3.6 0 4.6 4 0 4H7.5l7 9" />
    </>
  ),
};

const LABEL: Record<Section, string> = { home: "Home", tasks: "Tasks", nikki: "Nikki", plans: "Plans", money: "Money" };
const ORDER: Section[] = ["home", "tasks", "nikki", "plans", "money"];

export function TabBar({ active, onPick, badges }: { active: Section; onPick: (s: Section) => void; badges: Partial<Record<Section, number>> }) {
  return (
    <nav className="tabbar" aria-label="Sections">
      {ORDER.map((s) => (
        <button key={s} className={`tabbar-item ${s} ${active === s ? "active" : ""}`} aria-current={active === s ? "page" : undefined} onClick={() => onPick(s)}>
          {s === "nikki" ? (
            <span className="tabbar-nikki" aria-hidden>
              <Avatar size={34} />
            </span>
          ) : (
            <svg className="tabbar-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
              {ICON[s]}
            </svg>
          )}
          <span className="tabbar-label">{LABEL[s]}</span>
          {badges[s] ? <span className="tabbar-badge" aria-label={`${badges[s]} waiting`}>{badges[s]}</span> : null}
        </button>
      ))}
    </nav>
  );
}

/** The sub-tabs at the top of a section: one row, scrolls sideways on a phone if it must. */
export function SubTabs<T extends string>({ items, active, onPick, label }: { items: { id: T; label: string; count?: number }[]; active: T; onPick: (id: T) => void; label: string }) {
  return (
    <div className="subtabs" role="tablist" aria-label={label}>
      {items.map((i) => (
        <button key={i.id} role="tab" aria-selected={active === i.id} className={active === i.id ? "active" : ""} onClick={() => onPick(i.id)}>
          {i.label}
          {i.count ? <span className="subtabs-count">{i.count}</span> : null}
        </button>
      ))}
    </div>
  );
}
