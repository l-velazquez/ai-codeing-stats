import { ChevronRight } from "lucide-react";
import { ProviderMark } from "@renderer/components/ProviderMark";
import { PROVIDERS, compact, dateTime, duration, modelName, money } from "@renderer/format";
import type { SessionStat } from "@shared/types";

export function SessionRow({ session }: { session: SessionStat }) {
  const { tokens, startedAt, endedAt } = session;
  return (
    <details className="session-entry">
      <summary className="session-row">
        <ChevronRight size={14} />
        <div className="identity-cell">
          <ProviderMark provider={session.provider} />
          <div>
            <strong title={session.project}>{session.project}</strong>
            <span>{session.models.length > 1 ? session.model : modelName(session.model)}</span>
          </div>
        </div>
        <span>{dateTime(endedAt)}</span>
        <span>{duration(startedAt, endedAt)}</span>
        <span>{compact(session.totalTokens)}</span>
        <strong>{money(session.cost)}{!session.priced && <small>Partial</small>}</strong>
      </summary>
      <div className="session-detail">
        <strong>{PROVIDERS[session.provider].label} · {session.models.map(modelName).join(", ") || modelName(session.model)}</strong>
        <span>{dateTime(startedAt)} – {dateTime(endedAt)} · {session.records} {session.records === 1 ? "turn" : "turns"}</span>
        <dl>
          <div><dt>Uncached input</dt><dd>{compact(tokens.uncachedInput)}</dd></div>
          <div><dt>Cached input</dt><dd>{compact(tokens.cachedInput)}</dd></div>
          <div><dt>Cache writes</dt><dd>{compact(tokens.cacheWrite5m + tokens.cacheWrite1h)}</dd></div>
          <div><dt>Output</dt><dd>{compact(tokens.output)}</dd></div>
          <div><dt>Cache savings</dt><dd>{money(session.savings)}</dd></div>
        </dl>
      </div>
    </details>
  );
}
