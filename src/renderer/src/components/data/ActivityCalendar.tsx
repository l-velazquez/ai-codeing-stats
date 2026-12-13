import type { CSSProperties } from "react";
import { CardTitle } from "@renderer/components/primitives/CardTitle";
import { money, shortDate } from "@renderer/format";
import type { StatsSnapshot } from "@shared/types";

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

export function ActivityCalendar({ snapshot }: { snapshot: StatsSnapshot }) {
  const data = snapshot.daily.slice(-84);
  const peak = Math.max(0, ...data.map((day) => day.cost));
  const busiest = data.find((day) => peak > 0 && day.cost === peak);
  const active = data.filter((day) => day.sessions > 0).length;
  const first = data[0];
  const last = data.at(-1);
  const start = first ? new Date(`${first.date}T12:00:00`) : null;
  const range = start && last ? `${shortDate(start.getTime())} – ${shortDate(Date.parse(`${last.date}T12:00:00`))}` : null;

  return (
    <div className="calendar-card panel">
      <CardTitle action={<span className="muted-label">{range}</span>}>Coding rhythm</CardTitle>
      {start ? (
        <>
          <div className="activity-grid" aria-hidden="true">
            {WEEKDAYS.map((day) => <small key={day}>{day}</small>)}
            {data.map((day, index) => (
              <span
                key={day.date}
                title={`${day.date}: ${money(day.cost)} · ${day.sessions} sessions`}
                style={{
                  gridColumnStart: index === 0 ? (start.getDay() + 6) % 7 + 1 : undefined,
                  "--heat": peak ? day.cost / peak : 0,
                } as CSSProperties}
              />
            ))}
          </div>
          {busiest ? <p className="visually-hidden">Highest spend on {busiest.date} at {money(busiest.cost)}.</p> : null}
          <div className="calendar-footer">
            <span>{active} active {active === 1 ? "day" : "days"}</span>
            <span aria-hidden="true">Less <i /><i /><i /><i /> More</span>
          </div>
        </>
      ) : <p className="muted-label">No activity in this range</p>}
    </div>
  );
}
