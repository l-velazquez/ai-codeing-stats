import { SubscriptionCard } from "@renderer/components/allowance/SubscriptionCard";
import { ProviderMark } from "@renderer/components/ProviderMark";
import { EmptyState } from "@renderer/components/primitives/EmptyState";
import { RANGE_LABELS } from "@renderer/components/shell/RangeControl";
import { PROVIDERS, compact, money } from "@renderer/format";
import type { StatsSnapshot } from "@shared/types";

export function PlansPage({
  snapshot,
  connectingClaude,
  onConnectClaude,
}: {
  snapshot: StatsSnapshot;
  connectingClaude: boolean;
  onConnectClaude: () => void;
}) {
  return (
    <div className="page-stack">
      <header className="report-heading">
        <div>
          <h2>Subscription limits</h2>
          <p>Each provider reports its own limits and reset times. The date range only changes local activity below.</p>
        </div>
      </header>
      <div className="subscription-grid">
        {snapshot.subscriptions.map((usage) => (
          <SubscriptionCard
            key={usage.provider}
            usage={usage}
            connectingClaude={connectingClaude}
            onConnectClaude={onConnectClaude}
          />
        ))}
        {!snapshot.subscriptions.length && <EmptyState compactMode label="No allowance reports available" />}
      </div>

      <header className="report-heading plan-activity">
        <h2>Local activity</h2>
        <span>{RANGE_LABELS[snapshot.range]}</span>
      </header>
      <section className="panel report-table" aria-label="Local usage by provider">
        <div className="plan-row report-columns">
          <span>Provider</span><span>Sessions</span><span>Tokens</span><span>Cache savings</span><span>API equivalent</span>
        </div>
        {snapshot.providers.map(({ provider, sessions, tokens, savings, cost }) => (
          <div key={provider} className="plan-row">
            <strong><ProviderMark provider={provider} />{PROVIDERS[provider].label}</strong>
            <span>{sessions}</span><span>{compact(tokens)}</span><span>{money(savings)}</span><strong>{money(cost)}</strong>
          </div>
        ))}
        {!snapshot.providers.length && <EmptyState compactMode label="No local usage in this range" />}
      </section>
      <p className="report-note">API equivalents estimate what this usage would cost at API rates. Your subscription price is separate.</p>
    </div>
  );
}
