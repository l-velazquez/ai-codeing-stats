import { CreditCard, RefreshCw } from "lucide-react";
import { ProviderMark } from "@renderer/components/ProviderMark";
import { isLive } from "@renderer/lib/allowance";
import { allowanceIsStale } from "@shared/menuBar";
import { PROVIDERS, ago } from "@renderer/format";
import { AllowanceMeter } from "@renderer/components/allowance/AllowanceMeter";
import type { SubscriptionUsage } from "@shared/types";

export function SubscriptionCard({
  usage,
  connectingClaude,
  onConnectClaude,
}: {
  usage: SubscriptionUsage;
  connectingClaude: boolean;
  onConnectClaude: () => void;
}) {
  const connected = isLive(usage);
  const stale = usage.windows.some((window) => allowanceIsStale(usage, window, Date.now()));
  const status = !connected ? "Activity only" : stale ? "Last report" : "Live";
  return (
    <section className="panel subscription-card" aria-label={PROVIDERS[usage.provider].label}>
      <div className="subscription-header">
        <div className="subscription-identity">
          <ProviderMark provider={usage.provider} />
          <div><strong>{PROVIDERS[usage.provider].label}</strong><span>{usage.plan ? `${usage.plan} plan` : "Subscription"}</span></div>
        </div>
        <span className="subscription-state" title={usage.detail}>
          <i className={connected && !stale ? "status-dot status-dot--connected" : "status-dot"} />
          {status}{connected && usage.updatedAt !== null ? ` · ${ago(usage.updatedAt)}` : ""}
        </span>
      </div>

      {connected ? (
        <div className="allowance-list">
          {usage.windows.map((window) => (
            <AllowanceMeter key={`${window.label}:${window.windowMinutes}`} window={window} />
          ))}
        </div>
      ) : (
        <div className="allowance-empty">
          <CreditCard size={21} />
          <strong>{usage.capture?.state === "waiting" ? "Waiting for Claude Code" : "Allowance not connected"}</strong>
          <p>{usage.detail}</p>
          {usage.capture?.state === "not-configured" ? (
            <button className="connect-button" onClick={onConnectClaude} disabled={connectingClaude}>
              {connectingClaude ? <><RefreshCw className="spin" size={12} /> Connecting…</> : "Connect Claude Code"}
            </button>
          ) : null}
        </div>
      )}
    </section>
  );
}
