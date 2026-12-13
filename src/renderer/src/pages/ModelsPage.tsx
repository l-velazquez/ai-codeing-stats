import { useState } from "react";
import { ArrowDown } from "lucide-react";
import { ProviderMark } from "@renderer/components/ProviderMark";
import { EmptyState } from "@renderer/components/primitives/EmptyState";
import { PROVIDERS, cacheRate, compact, modelName, money, percent } from "@renderer/format";
import { totalTokens } from "@shared/tokenMath";
import type { ModelStat, StatsSnapshot } from "@shared/types";

const metrics = [
  { key: "cost", label: "Spend", format: money },
  { key: "totalTokens", label: "Tokens", format: compact },
  { key: "sessions", label: "Sessions", format: String },
] as const;
type Metric = (typeof metrics)[number]["key"];

function modelKey(model: ModelStat) {
  return `${model.provider}:${model.model}`;
}

function ModelDetail({ model }: { model: ModelStat }) {
  const { tokens } = model;
  const total = totalTokens(tokens);
  const parts = [
    { label: "Cached input", value: tokens.cachedInput, color: "var(--accent)" },
    { label: "Uncached input", value: tokens.uncachedInput, color: "var(--text-2)" },
    { label: "Cache writes", value: tokens.cacheWrite5m + tokens.cacheWrite1h, color: "var(--warning)" },
    { label: "Output", value: tokens.output, color: "var(--mint)" },
  ];
  return (
    <aside className="panel model-detail" aria-label="Selected model">
      <div className="identity-cell">
        <ProviderMark provider={model.provider} />
        <div><strong title={model.model}>{modelName(model.model)}</strong><span>{PROVIDERS[model.provider].label}</span></div>
      </div>
      <div className="model-spend">
        <strong>{money(model.cost)}</strong>
        <span>{model.priced ? "API equivalent" : "Partial estimate"}</span>
      </div>
      <div className="model-mix">
        <h3>Token breakdown</h3>
        <div className="mix-track" aria-hidden="true">
          {parts.map(({ label, value, color }) => (
            <i key={label} style={{ width: total ? `${value / total * 100}%` : 0, background: color }} />
          ))}
        </div>
        {parts.map(({ label, value, color }) => (
          <div className="mix-item" key={label}>
            <i style={{ background: color }} />{label}<strong title={value.toLocaleString()}>{compact(value)}</strong>
          </div>
        ))}
      </div>
      <dl className="model-facts">
        <div><dt>Cache hit rate</dt><dd>{percent(cacheRate(tokens))}</dd></div>
        <div><dt>Cache savings</dt><dd>{money(model.savings)}</dd></div>
        <div><dt>Cost per session</dt><dd>{model.sessions ? money(model.cost / model.sessions) : "—"}</dd></div>
      </dl>
    </aside>
  );
}

export function ModelsPage({ snapshot }: { snapshot: StatsSnapshot }) {
  const [metric, setMetric] = useState<Metric>("cost");
  const [selected, setSelected] = useState<string | null>(null);
  const models = [...snapshot.models].sort((a, b) => b[metric] - a[metric]);
  const current = models.find((model) => modelKey(model) === selected) ?? models[0];
  const peak = models[0]?.[metric] ?? 0;

  return (
    <div className="page-stack">
      <header className="report-heading">
        <div>
          <h2>Model comparison</h2>
          <p>Select a model to inspect its usage and cache savings.</p>
        </div>
        <span>{models.length} {models.length === 1 ? "model" : "models"}</span>
      </header>
      {current ? (
        <div className="model-browser">
          <section className="panel report-table model-ranking" aria-label="Model ranking">
            <div className="ranking-row report-columns">
              <span>Model</span>
              {metrics.map(({ key, label }) => (
                <button key={key} aria-pressed={metric === key} onClick={() => setMetric(key)}>
                  {metric === key && <ArrowDown size={13} />}{label}
                </button>
              ))}
            </div>
            {models.map((model) => (
              <button key={modelKey(model)} className="ranking-row" aria-pressed={current === model}
                onClick={() => setSelected(modelKey(model))}>
                <div className="identity-cell">
                  <ProviderMark provider={model.provider} />
                  <div><strong title={model.model}>{modelName(model.model)}</strong><span>{PROVIDERS[model.provider].label}{!model.priced && " · Partial"}</span></div>
                </div>
                {metrics.map(({ key, format }) => (
                  <span className="report-number" key={key} data-ranked={metric === key}>
                    {format(model[key])}
                    {metric === key && <i className={`series--${model.provider}`} style={{ width: peak ? `${model[key] / peak * 100}%` : 0 }} />}
                  </span>
                ))}
              </button>
            ))}
          </section>
          <ModelDetail model={current} />
        </div>
      ) : <EmptyState label="No model usage in this range" />}
    </div>
  );
}
