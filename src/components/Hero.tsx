import type { AppState } from "../../shared/types";
import type { AppActions } from "../App";
import { fmtDate, fmtDuration, toMin } from "../util";
import { Avatar } from "./Avatar";
import { ProgressRing } from "./Today";
import { doneTodayTasks } from "./DayRhythm";
import { useAreaFilter } from "../areaFilter";
import { AREAS } from "../../shared/areas";
import { dayListTasks, type useTimerControls } from "./TaskList";

const greeting = (time: string) => (toMin(time) < 5 * 60 ? "Still up" : toMin(time) < 12 * 60 ? "Good morning" : toMin(time) < 18 * 60 ? "Good afternoon" : "Good evening");

/**
 * The top of Today: Nikki says hello, how the day stands, and the one thing worth starting. The wording is fixed
 * (never AI-written) and every number comes from the app's own records.
 */
export function TodayHero({
  state,
  timers,
  menu,
}: {
  state: AppState;
  actions: AppActions;
  timers: ReturnType<typeof useTimerControls>;
  menu: React.ReactNode;
}) {
  const day = state.days[0];
  // Focused on an area (the chips above): every count, and Next up, is for that area only.
  const focus = useAreaFilter();
  // Same tasks as the list below, so the numbers always match it.
  const openIds = dayListTasks(state, state.today).map((t) => t.id).filter((id) => focus.show([`task:${id}`]));
  const open = openIds.length;
  const done = doneTodayTasks(state).filter((t) => focus.show([`task:${t.id}`])).length;
  const areaName = focus.area === "none" ? "with no area" : focus.area ? `in ${AREAS.find((a) => a.id === focus.area)?.short ?? ""}` : "";
  const first = state.profile.name.trim().split(/\s+/)[0];
  const meta = state.taskMeta;
  const urgent = state.tasks.filter((t) => t.status === "open" && ["overdue", "at_risk"].includes(meta[t.id]?.deadlineStatus ?? "")).length;
  const suggested = !state.running && state.suggestion && openIds.includes(state.suggestion.taskId) ? state.tasks.find((t) => t.id === state.suggestion!.taskId) : null;
  const next = state.running ? null : suggested ?? (focus.area ? state.tasks.find((t) => t.id === openIds[0]) ?? null : null);
  const nextWhy = suggested ? state.suggestion!.reason : "First on this area's list";

  let line: string;
  if (state.running) line = "You're in the zone. I'll keep the clock for you.";
  else if (focus.area) line = open ? `${open} on today's list ${areaName}${done ? `, ${done} done` : ""}.` : done ? `Everything ${areaName} on today's list is done.` : `Nothing ${areaName} on today's list.`;
  else if (open === 0 && done > 0) line = "Everything on today's list is done. Nicely done.";
  else if (open === 0) line = "Nothing on today's list yet. Add a task, or tell me what's on your mind.";
  else if (urgent) line = `${open} on your list — ${urgent} need${urgent === 1 ? "s" : ""} attention first.`;
  else line = `${open} on your list${day.availableMinutes ? ` and about ${fmtDuration(day.availableMinutes)} free` : ""}. Pick any, in any order.`;

  return (
    <section className="hero" aria-label="Today">
      <div className="hero-top">
        <Avatar size={58} glow />
        <div className="hero-text">
          <div className="hero-eyebrow">{fmtDate(state.today)}</div>
          <h2 className="hero-title">
            {greeting(state.now)}
            {first ? `, ${first}` : ""}
          </h2>
          <p className="hero-line">{line}</p>
        </div>
        <div className="hero-side">
          {open + done > 0 && (
            <div className="hero-progress">
              <ProgressRing done={done} total={done + open} size={54} />
              <span className="hero-progress-caption">done today</span>
            </div>
          )}
          {menu}
        </div>
      </div>
      {next && (
        <div className="hero-next">
          <span className="hero-next-label">Next up</span>
          <span className="hero-next-title">{next.title}</span>
          <span className="hero-next-why">{nextWhy}</span>
          <button className="btn small primary" onClick={() => timers.start(next)} aria-label={`Start ${next.title}`}>
            Start
          </button>
        </div>
      )}
    </section>
  );
}
