import { useState } from "react";
import { getThemeChoice, setThemeChoice, type ThemeChoice } from "../theme";

const OPTIONS: { value: ThemeChoice; label: string }[] = [
  { value: "dark", label: "Dark" },
  { value: "light", label: "Light" },
  { value: "auto", label: "Auto" },
];

/** Light, dark, or follow the phone. Saved on this device. */
export function AppearanceCard() {
  const [choice, setChoice] = useState<ThemeChoice>(getThemeChoice());
  return (
    <section className="card" aria-label="Appearance">
      <h2 className="h3">Appearance</h2>
      <div className="segmented" role="radiogroup" aria-label="Theme">
        {OPTIONS.map((o) => (
          <button
            key={o.value}
            role="radio"
            aria-checked={choice === o.value}
            className={choice === o.value ? "active" : ""}
            onClick={() => {
              setChoice(o.value);
              setThemeChoice(o.value);
            }}
          >
            {o.label}
          </button>
        ))}
      </div>
      <p className="muted small">Auto follows your phone’s light or dark setting. Saved on this device.</p>
    </section>
  );
}

/** One-tap switch in the top bar. */
export function ThemeQuickToggle() {
  const [, force] = useState(0);
  const light = typeof document !== "undefined" && document.documentElement.getAttribute("data-theme") === "light";
  return (
    <button
      className="theme-quick"
      aria-label={light ? "Switch to dark mode" : "Switch to light mode"}
      title={light ? "Dark mode" : "Light mode"}
      onClick={() => {
        setThemeChoice(light ? "dark" : "light");
        force((n) => n + 1);
      }}
    >
      {light ? (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z" />
        </svg>
      ) : (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
          <circle cx="12" cy="12" r="4" />
          <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
        </svg>
      )}
    </button>
  );
}
