import { ChevronRight } from "lucide-react";
import type { SubscriptionUsage, SubscriptionWindow } from "@shared/types";
import { allowanceIsStale } from "@shared/menuBar";
import { PROVIDERS, ago, clockTime, duration } from "@renderer/format";
import { ProviderMark } from "@renderer/components/ProviderMark";
import { AllowanceMeter } from "@renderer/components/allowance/AllowanceMeter";
import { RunwayChart } from "@renderer/components/allowance/RunwayChart";
import { headroom, isLive, leadAllowance, pressureFor } from "@renderer/lib/allowance";
import { runwayFor } from "@renderer/lib/runway";
import { windowAfterReset } from "@shared/allowance";

interface Reading {
  readonly usage: SubscriptionUsage;
  readonly window: SubscriptionWindow;
}

/** The headline figure and the sentence under it, for one reading. */
function copyFor(reading: Reading, now: number): { figure: string; sentence: string } {
  const { usage, window: allowance } = reading;
  const left = Math.round(headroom(allowance, now));
  const resets = clockTime(allowance.resetsAt, now);
  const projection = runwayFor(allowance, now);
  const stale = allowanceIsStale(usage, allowance, now);

  if (allowance.resetsAt <= now) {
    return {
      figure: "Allowance reset",
      sentence: `This window reset at ${resets}. The bar was reset automatically from that known time.`,
    };
  }
  if (left <= 0) {
    return { figure: "Allowance spent", sentence: `Nothing left in this window. Resets at ${resets}.` };
  }
  if (stale && usage.updatedAt !== null) {
    return {
      figure: `${left}% left`,
      sentence: `${PROVIDERS[usage.provider].label} last reported this ${ago(usage.updatedAt)}, so the pace behind it may have moved.`,
    };
  }
  if (projection === null) {
    return {
      figure: `${left}% left`,
      sentence: "Too early in this window to read a pace.",
    };
  }
  if (projection.survivesWindow) {
    return {
      figure: "On track for reset",
      sentence: `${left}% left. At this pace you’ll use about ${Math.round(projection.projectedPercent)}% by the reset at ${resets}.`,
    };
  }
  const exhaustsAt = projection.exhaustsAt ?? allowance.resetsAt;
  return {
    figure: `${duration(now, now + projection.runwayMs)} remaining`,
    sentence: `${left}% left. On this pace you hit the limit at ${clockTime(exhaustsAt, now)}, ${duration(exhaustsAt, allowance.resetsAt)} before reset.`,
  };
}

/** Live plan limits are independent of the spending date range. */
export function RunwayPanel({
  subscriptions,
  onOpenDetail,
  now = Date.now(),
}: {
  subscriptions: readonly SubscriptionUsage[];
  onOpenDetail: () => void;
  now?: number;
}) {
  const lead = leadAllowance(subscriptions, now);
  if (!lead) return null;

  const projection = runwayFor(lead.window, now);
  const stale = allowanceIsStale(lead.usage, lead.window, now);
  const { figure, sentence } = copyFor(lead, now);
  const pressure = pressureFor(lead.window, now);

  const others = subscriptions
    .filter(isLive)
    .flatMap((usage) => usage.windows.map((window) => ({ usage, window: windowAfterReset(window, now) })))
    .filter(({ usage, window }) =>
      `${usage.provider}:${window.label}:${window.windowMinutes}` !==
      `${lead.usage.provider}:${lead.window.label}:${lead.window.windowMinutes}`,
    );

  return (
    <section className="panel runway" aria-label="Live allowance" data-pressure={pressure}>
      <header className="runway-head">
        <div className="runway-identity">
          <ProviderMark provider={lead.usage.provider} />
          <div>
            <strong>{PROVIDERS[lead.usage.provider].label}</strong>
            <span>
              {lead.window.label}
              {lead.usage.plan ? ` · ${lead.usage.plan} plan` : ""}
            </span>
          </div>
        </div>
        <button className="text-action" onClick={onOpenDetail}>
          Plans <ChevronRight size={13} />
        </button>
      </header>

      <div className="runway-figure">{figure}</div>
      <p className="runway-sentence">{sentence}</p>

      {projection && !stale ? (
        <RunwayChart window={lead.window} runway={projection} now={now} />
      ) : (
        <AllowanceMeter window={lead.window} now={now} />
      )}

      {others.length > 0 ? (
        <div className="runway-others">
          {others.map(({ usage, window: allowance }) => (
            <button
              key={`${usage.provider}:${allowance.label}`}
              className="runway-other"
              onClick={onOpenDetail}
              data-pressure={pressureFor(allowance, now)}
            >
              <ProviderMark provider={usage.provider} small />
              <span>{PROVIDERS[usage.provider].label}</span>
              <small>{allowance.label}</small>
              <strong>{Math.round(headroom(allowance, now))}% left</strong>
            </button>
          ))}
        </div>
      ) : null}
    </section>
  );
}
