import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { DailyPoint, Provider } from "@shared/types";
import { PROVIDERS, compact, money, shortDate } from "@renderer/format";

const HEIGHT = 176;
const TOP = 10;
const BOTTOM = 26;
const PLOT = HEIGHT - TOP - BOTTOM;
const STACK: readonly Provider[] = ["codex", "claude", "opencode"];

/** The scanner buckets by local date. ISO date-only parsing would use UTC. */
function dayLabel(day: DailyPoint): string {
  return shortDate(Date.parse(`${day.date}T12:00:00`));
}

function niceCeiling(peak: number): number {
  if (peak <= 0) return 1;
  const magnitude = 10 ** Math.floor(Math.log10(peak));
  for (const step of [1, 2, 3, 4, 5, 6, 8, 10]) {
    if (peak <= step * magnitude) return step * magnitude;
  }
  return 10 * magnitude;
}

interface BarLayout {
  slot: number;
  barWidth: number;
  ceiling: number;
  highlight: Provider | null;
}

function DayBar({ item, position, slot, barWidth, ceiling, highlight }: BarLayout & { item: DailyPoint; position: number }) {
  let y = TOP + PLOT;
  return (
    <g>
      {STACK.map((provider) => {
        const value = item.byProvider[provider];
        if (!value) return null;
        const height = value / ceiling * PLOT;
        y -= height;
        return (
          <rect
            key={provider}
            className={`series series--${provider}`}
            opacity={highlight && highlight !== provider ? 0.18 : 1}
            x={slot * (position + 0.5) - barWidth / 2}
            y={y}
            width={barWidth}
            height={height}
            rx={Math.min(2, barWidth / 4)}
          />
        );
      })}
    </g>
  );
}

/** Memoized so moving the hover does not re-render years of bars. */
const Bars = memo(function Bars({ data, ...layout }: BarLayout & { data: DailyPoint[] }) {
  return data.map((item, i) => <DayBar key={item.date} item={item} position={i} {...layout} />);
});

export function UsageChart({ data, highlight }: { data: DailyPoint[]; highlight: Provider | null }) {
  const container = useRef<HTMLDivElement>(null);
  const bars = useRef<SVGGElement>(null);
  const [hover, setHover] = useState<number | null>(null);
  const [width, setWidth] = useState(600);

  useEffect(() => {
    const node = container.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry.contentRect.width > 0) setWidth(entry.contentRect.width);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const peak = useMemo(() => data.reduce((max, day) => Math.max(max, day.cost), 0), [data]);
  const ceiling = niceCeiling(peak);
  const slot = width / Math.max(1, data.length);
  const barWidth = Math.min(32, slot * (slot < 8 ? 0.85 : 0.7));
  const tickCount = Math.min(data.length, Math.max(2, Math.floor(width / 84)));
  const ticks = Array.from({ length: tickCount }, (_, i) =>
    Math.round(i * (data.length - 1) / Math.max(1, tickCount - 1)),
  );
  const index = Math.min(hover ?? data.length - 1, data.length - 1);
  const day = data[index];
  const layout: BarLayout = { slot, barWidth, ceiling, highlight };
  const details = STACK.filter((provider) => day?.byProvider[provider] > 0);
  const center = (index + 0.5) * slot;
  // Keep the selected bar visible, including at both edges of the chart.
  const tipLeft = center < width / 2 ? center + barWidth / 2 + 6 : center - barWidth / 2 - 6;
  const summary = details.map((provider) => `${PROVIDERS[provider].label} ${money(day.byProvider[provider])}`).join(", ");

  // The selected day is drawn again above the faded bars. Hide the faded copy, which would show
  // through translucent highlight segments, without re-rendering the other bars.
  useLayoutEffect(() => {
    const faded = hover === null ? null : bars.current?.children[index];
    faded?.setAttribute("visibility", "hidden");
    return () => faded?.removeAttribute("visibility");
  }, [hover, index, data]);

  return (
    <div className="usage-chart" ref={container}>
      {data.length ? (
        <>
          <svg width="100%" height={HEIGHT} role="img" aria-label={`Daily API-equivalent cost by provider. Peak ${money(peak)}.`}>
            {[1, 0.75, 0.5, 0.25, 0].map((fraction) => {
              const y = TOP + (1 - fraction) * PLOT;
              const value = ceiling * fraction;
              return (
                <g key={fraction}>
                  <text x={-10} y={y} textAnchor="end" dominantBaseline="middle">
                    {value >= 1000 ? `$${compact(value)}` : Number.isInteger(value) ? `$${value}` : money(value)}
                  </text>
                  <line className="chart-grid" x1="0" x2={width} y1={y} y2={y} />
                </g>
              );
            })}
            {/* One fade for all bars: a fade per day costs the GPU a layer per day. */}
            <g ref={bars} opacity={hover !== null ? 0.55 : 1}><Bars data={data} {...layout} /></g>
            {hover !== null && <DayBar item={day} position={index} {...layout} />}
            {ticks.map((tick, i) => (
              <text
                key={tick}
                x={i === 0 ? 0 : i === ticks.length - 1 ? width : slot * (tick + 0.5)}
                textAnchor={i === 0 ? "start" : i === ticks.length - 1 ? "end" : "middle"}
                y={HEIGHT - 3}
              >
                {dayLabel(data[tick])}
              </text>
            ))}
          </svg>
          <input
            type="range"
            min={0}
            max={data.length - 1}
            value={index}
            aria-label="Inspect daily spend"
            aria-valuetext={`${dayLabel(day)}, ${money(day.cost)}, ${day.sessions} ${day.sessions === 1 ? "session" : "sessions"}. ${summary}`}
            onFocus={() => setHover(index)}
            onBlur={() => setHover(null)}
            onChange={(event) => setHover(event.target.valueAsNumber)}
            onMouseMove={(event) => {
              const offset = event.clientX - event.currentTarget.getBoundingClientRect().left;
              setHover(Math.max(0, Math.min(data.length - 1, Math.floor(offset / slot))));
            }}
            onMouseLeave={(event) => { if (!event.currentTarget.matches(":focus-visible")) setHover(null); }}
            onKeyDown={(event) => { if (event.key === "Escape") setHover(null); }}
          />
          {hover !== null && (
            <div className="chart-tooltip" style={{ left: tipLeft, transform: center < width / 2 ? undefined : "translateX(-100%)" }} aria-hidden="true">
              <strong>{dayLabel(day)} <span>{money(day.cost)}</span></strong>
              {details.map((provider) => (
                <div key={provider}>
                  <i className={`series series--${provider}`} />
                  {PROVIDERS[provider].label}
                  <span>{money(day.byProvider[provider])}</span>
                </div>
              ))}
              <small>{day.sessions} {day.sessions === 1 ? "session" : "sessions"}</small>
            </div>
          )}
        </>
      ) : <p className="chart-empty">No recorded usage in this range</p>}
    </div>
  );
}
