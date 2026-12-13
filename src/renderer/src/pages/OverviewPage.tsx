import { useState } from "react";
import { ChevronRight } from "lucide-react";
import type { PageId } from "@renderer/app/routes";
import { UsageChart } from "@renderer/components/UsageChart";
import { ActivityCalendar } from "@renderer/components/data/ActivityCalendar";
import { ModelRow } from "@renderer/components/data/ModelRow";
import { ProjectRow } from "@renderer/components/data/ProjectRow";
import { ProviderBreakdown } from "@renderer/components/data/ProviderBreakdown";
import { CardTitle } from "@renderer/components/primitives/CardTitle";
import { EmptyState } from "@renderer/components/primitives/EmptyState";
import { StatRail } from "@renderer/components/primitives/StatRail";
import { RANGE_LABELS } from "@renderer/components/shell/RangeControl";
import { AllowanceHeadline } from "@renderer/components/allowance/AllowanceHeadline";
import { RecentWork } from "@renderer/components/data/RecentWork";
import type { RecentGithubDays } from "@renderer/hooks/useRecentGithubDays";
import type { DayCost } from "@renderer/hooks/useDailyCostIndex";
import { compact, money, percent } from "@renderer/format";
import type { Provider, StatsSnapshot } from "@shared/types";

export function OverviewPage({
  snapshot,
  navigate,
  github,
  dailyCost,
  connectingClaude,
  onConnectClaude,
}: {
  snapshot: StatsSnapshot;
  navigate: (page: PageId) => void;
  github: RecentGithubDays;
  dailyCost: ReadonlyMap<string, DayCost>;
  connectingClaude: boolean;
  onConnectClaude: () => void;
}) {
  const [highlight, setHighlight] = useState<Provider | null>(null);
  const selected = snapshot.providers.some((entry) => entry.provider === highlight) ? highlight : null;
  const maxProject = snapshot.projects[0]?.cost ?? 1;
  const inputTokens =
    snapshot.summary.tokens.uncachedInput +
    snapshot.summary.tokens.cachedInput +
    snapshot.summary.tokens.cacheWrite5m +
    snapshot.summary.tokens.cacheWrite1h;
  const sessions = Math.max(1, snapshot.summary.sessions);
  return (
    <>
      <div className="overview-hero">
        <section className="spend" aria-label="API-equivalent spend">
          <div className="spend-heading">
            <div>
              <h2>API-equivalent spend</h2>
              <strong className="spend-total">{money(snapshot.summary.cost)}</strong>
              <p>{snapshot.summary.sessions} {snapshot.summary.sessions === 1 ? "session" : "sessions"} · {RANGE_LABELS[snapshot.range].toLowerCase()}</p>
            </div>
            <div className="spend-pace">
              <span>30-day pace</span>
              <strong>{money(snapshot.summary.projectedMonthly)}</strong>
            </div>
          </div>
          <UsageChart key={snapshot.range} data={snapshot.daily} highlight={selected} />
          <ProviderBreakdown snapshot={snapshot} highlight={selected} onHighlight={setHighlight} />
        </section>

        <AllowanceHeadline
          snapshot={snapshot}
          connecting={connectingClaude}
          onConnectClaude={onConnectClaude}
          onOpenDetail={() => navigate("plans")}
        />
      </div>

      <StatRail
        stats={[
          {
            label: "Processed tokens",
            value: compact(snapshot.summary.totalTokens),
            detail: `${compact(inputTokens)} input · ${compact(snapshot.summary.tokens.output)} output`,
          },
          {
            label: "Cache hit rate",
            value: percent(snapshot.summary.cacheHitRate),
            detail: `${compact(snapshot.summary.tokens.cachedInput)} tokens reused`,
          },
          {
            label: "Cache savings",
            value: money(snapshot.summary.savings),
            detail: "vs. uncached input",
          },
          {
            label: "Average session",
            value: money(snapshot.summary.cost / sessions),
            detail: `${compact(snapshot.summary.totalTokens / sessions)} tokens each`,
          },
        ]}
      />

      <RecentWork
        github={github}
        spend={dailyCost}
        onOpenContributions={() => navigate("github")}
      />

      <section className="split-panels">
        <div className="panel list-panel">
          <CardTitle action={<button className="text-action" onClick={() => navigate("models")}>View all <ChevronRight size={13} /></button>}>Models</CardTitle>
          <div className="table-well well">
            <div className="table-header model-row"><span>Model</span><span>Cache efficiency</span><span>Spend</span><span>Tokens</span><span>Runs</span></div>
            {snapshot.models.slice(0, 5).map((model) => <ModelRow key={`${model.provider}:${model.model}`} model={model} />)}
            {snapshot.models.length === 0 ? <EmptyState compactMode label="No model usage in this range" /> : null}
          </div>
        </div>
        <ActivityCalendar snapshot={snapshot} />
      </section>

      <section className="panel list-panel project-panel">
        <CardTitle action={<button className="text-action" onClick={() => navigate("projects")}>View all <ChevronRight size={13} /></button>}>Most active projects</CardTitle>
        <div className="table-well well">
          {snapshot.projects.slice(0, 5).map((project) => <ProjectRow key={project.path || project.name} project={project} maxCost={maxProject} />)}
          {snapshot.projects.length === 0 ? <EmptyState compactMode label="No workspace activity in this range" /> : null}
        </div>
      </section>
    </>
  );
}
