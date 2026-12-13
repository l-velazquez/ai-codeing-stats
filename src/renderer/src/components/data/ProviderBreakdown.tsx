import { PROVIDERS, compact, money, percent } from "@renderer/format";
import type { Provider, StatsSnapshot } from "@shared/types";

export function ProviderBreakdown({
  snapshot,
  highlight,
  onHighlight,
}: {
  snapshot: StatsSnapshot;
  highlight: Provider | null;
  onHighlight: (provider: Provider | null) => void;
}) {
  const total = snapshot.summary.cost;
  if (!snapshot.providers.length) return null;
  return (
    <div className="provider-legend" role="group" aria-label="Highlight a provider in the daily chart">
      {snapshot.providers.map(({ provider, cost, sessions, tokens }) => {
        const active = highlight === provider;
        const label = PROVIDERS[provider].label;
        return (
          <button
            key={provider}
            aria-pressed={active}
            onClick={() => onHighlight(active ? null : provider)}
            title={active ? "Show all providers" : `Highlight ${label} in the chart`}
          >
            <span><i className={`series series--${provider}`} />{label}</span>
            <strong>{money(cost)} <small>{total > 0 ? percent(cost / total) : "—"}</small></strong>
            <small>{sessions} {sessions === 1 ? "session" : "sessions"} · {compact(tokens)} tokens</small>
          </button>
        );
      })}
    </div>
  );
}
