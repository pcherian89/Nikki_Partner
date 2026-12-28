import { useEffect, useState } from "react";
import type { AppState, GoalStatus } from "../../shared/types";
import type { AppActions } from "../App";
import { api } from "../api";
import { LandView } from "../components/LandView";
import { MoneyView } from "../components/MoneyView";
import { ProjectPage, progressText } from "../components/Projects";
import { fmtDate } from "../util";
import { SubTabs } from "./TabBar";

/**
 * Plans (design review, 27 Dec): every plan in one place, whatever its kind. A plan has a start and an end: the
 * recovery plan, the land sale, and each goal Nikki planned with you (a project). Each card shows how it's going and
 * opens the plan's own page. Money is not here: it carries on when a plan ends.
 */
const WORD: Record<GoalStatus, string> = { achieved: "Achieved", off_track: "Off track", blocked: "Blocked", unknown: "Needs an update", at_risk: "At risk", on_track: "On track", ahead: "Ahead", upcoming: "Not started" };

export function PlansView({ state, actions, open, onOpen }: { state: AppState; actions: AppActions; open: string | null; onOpen: (id: string | null) => void }) {
  const [tab, setTab] = useState<"active" | "finished">("active");
  const [steps, setSteps] = useState<{ total: number; done: number; next: string | null } | null>(null);
  useEffect(() => {
    if (!state.money?.plan) return;
    void api<{ money: { planProgress: { total: number; done: number; nextUp: { title: string }[] } | null } }>("GET", "/api/money")
      .then((r) => r.money.planProgress && setSteps({ total: r.money.planProgress.total, done: r.money.planProgress.done, next: r.money.planProgress.nextUp[0]?.title ?? null }))
      .catch(() => undefined);
  }, [state.money?.plan]);

  const back = <button className="link small plans-back" onClick={() => onOpen(null)}>← Plans</button>;
  if (open === "recovery") return <div>{back}<MoneyView state={state} actions={actions} tab="plan" /></div>;
  if (open === "land") return <LandView state={state} actions={actions} onBack={() => onOpen(null)} backLabel="Plans" />;
  if (open?.startsWith("project:")) return <ProjectPage state={state} actions={actions} projectId={open.slice(8)} onBack={() => onOpen(null)} backLabel="Plans" />;

  const today = state.today;
  const plan = state.money?.plan;
  // The recovery plan's file also made a project of the same name for its tasks: it's shown once, as the money plan.
  const own = state.projects.filter((p) => p.title !== plan?.name);
  const live = own.filter((p) => p.status === "active" || p.status === "paused");
  const finished = own.filter((p) => p.status === "completed" || p.status === "archived");
  // The plan file's steps can stop before its monthly targets do (steps are added 30 days at a time): the plan stays
  // active until its last target month ends.
  const targetsEnd = plan?.targetsEnd ?? null;
  const planLive = !!plan && (plan.end >= today || (!!targetsEnd && targetsEnd >= today));
  const land = state.land;
  const goals = state.money?.goals ?? [];
  return (
    <div className="plans">
      <SubTabs label="Plans" active={tab} onPick={setTab} items={[{ id: "active", label: "Active", count: live.length + (planLive ? 1 : 0) + (land ? 1 : 0) }, { id: "finished", label: "Finished", count: finished.length + (plan && !planLive ? 1 : 0) }]} />
      <div className="plans-intro">
        <p className="muted">Each plan has a goal, steps and an end date. Its steps join your tasks on the right day, and Nikki checks progress with you in the weekly review.</p>
        <button className="btn primary" onClick={() => actions.focusComposer("I have a goal: ")}>+ New goal</button>
      </div>
      {tab === "active" ? (
        <ul className="plans-list">
          {planLive && (
            <li>
              <button className="plan-card" data-kind="money" onClick={() => onOpen("recovery")}>
                <span className="plan-kind">Money plan</span>
                <strong className="plan-title">{plan!.name}</strong>
                <span className="muted small">{targetsEnd && targetsEnd > plan!.end ? `${fmtDate(plan!.start, false)} to ${fmtDate(targetsEnd, false)} · steps planned to ${fmtDate(plan!.end, false)}` : `${fmtDate(plan!.start, false)} to ${fmtDate(plan!.end, false)}`}{steps ? ` · ${steps.done} of ${steps.total} steps done` : ""}</span>
                {steps && <span className="plan-bar" aria-hidden><span style={{ width: `${Math.round((100 * steps.done) / Math.max(1, steps.total))}%` }} /></span>}
                {goals.length > 0 && (
                  <span className="plan-goals">
                    {goals.slice(0, 4).map((g) => (
                      <span key={g.name} className={`plan-goal s-${g.status}`}>
                        {g.name}: {WORD[g.status]}
                      </span>
                    ))}
                  </span>
                )}
                {steps?.next && <span className="plan-next">Next: {steps.next}</span>}
              </button>
            </li>
          )}
          {land && (
            <li>
              <button className="plan-card" data-kind="land" onClick={() => onOpen("land")}>
                <span className="plan-kind">{planLive ? "Part of the recovery plan" : "Sale"}</span>
                <strong className="plan-title">Land sale</strong>
                <span className="muted small">{!land.brokers.length ? "No brokers added yet: open it and paste your list" : land.deadline ? `Hoped-for date: ${fmtDate(land.deadline, false)}` : "Deadline not set yet"}</span>
                <span className="plan-goals">
                  {land.counters.slice(0, 3).map((c) => (
                    <span key={c.key} className="plan-goal">
                      {c.label}: {c.n}/{c.target}
                    </span>
                  ))}
                </span>
                {land.decisions[0] && <span className="plan-next warn">Needs you: {land.decisions[0].text}</span>}
              </button>
            </li>
          )}
          {live.map((p) => {
            const g = p.progress;
            const next = p.milestones.find((m) => m.status !== "done");
            return (
              <li key={p.id}>
                <button className="plan-card" data-kind="goal" onClick={() => onOpen(`project:${p.id}`)}>
                  <span className="plan-kind">Goal</span>
                  <strong className="plan-title">{p.title}</strong>
                  <span className="muted small">{p.targetDate ? `By ${fmtDate(p.targetDate, false)} · ` : ""}{progressText(p)}</span>
                  <span className="plan-bar" aria-hidden><span style={{ width: `${Math.round((100 * g.tasksDone) / Math.max(1, g.tasksTotal))}%` }} /></span>
                  {next && <span className="plan-next">Next milestone: {next.title}{next.targetDate ? `, ${fmtDate(next.targetDate, false)}` : ""}</span>}
                </button>
              </li>
            );
          })}
          {!planLive && !land && !live.length && <p className="muted">No plans yet. Tell Nikki a goal and she'll build the plan with you.</p>}
        </ul>
      ) : (
        <ul className="plans-list">
          {plan && !planLive && (
            <li>
              <button className="plan-card" data-kind="money" onClick={() => onOpen("recovery")}>
                <span className="plan-kind">Money plan · finished</span>
                <strong className="plan-title">{plan.name}</strong>
              </button>
            </li>
          )}
          {finished.map((p) => (
            <li key={p.id}>
              <button className="plan-card" data-kind="goal" onClick={() => onOpen(`project:${p.id}`)}>
                <span className="plan-kind">Goal · {p.status === "completed" ? "done" : "archived"}</span>
                <strong className="plan-title">{p.title}</strong>
                <span className="muted small">{progressText(p)}</span>
              </button>
            </li>
          ))}
          {!finished.length && !(plan && !planLive) && <p className="muted">Finished plans will be kept here.</p>}
        </ul>
      )}
    </div>
  );
}
