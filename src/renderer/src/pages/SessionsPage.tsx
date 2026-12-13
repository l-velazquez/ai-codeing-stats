import { useEffect, useMemo, useRef, useState } from "react";
import { SearchField } from "@renderer/components/primitives/SearchField";
import { PROVIDERS, compact, modelName, money } from "@renderer/format";
import { SessionRow } from "@renderer/components/data/SessionRow";
import { EmptyState } from "@renderer/components/primitives/EmptyState";
import type { Provider, StatsSnapshot } from "@shared/types";

const PAGE_SIZE = 50;

export function SessionsPage({ snapshot }: { snapshot: StatsSnapshot }) {
  const [query, setQuery] = useState("");
  const [provider, setProvider] = useState<Provider | null>(null);
  const [page, setPage] = useState(0);
  const ledger = useRef<HTMLElement>(null);
  const sessions = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    return snapshot.sessions.filter((session) => {
      if (provider && session.provider !== provider) return false;
      if (!normalized) return true;
      return [session.project, session.model, ...session.models, ...session.models.map(modelName), PROVIDERS[session.provider].label]
        .some((value) => value.toLowerCase().includes(normalized));
    });
  }, [query, provider, snapshot.sessions]);
  const totals = useMemo(() => sessions.reduce((sum, session) => ({
    cost: sum.cost + session.cost,
    tokens: sum.tokens + session.totalTokens,
  }), { cost: 0, tokens: 0 }), [sessions]);
  const pageCount = Math.max(1, Math.ceil(sessions.length / PAGE_SIZE));
  const currentPage = Math.min(page, pageCount - 1);
  const start = currentPage * PAGE_SIZE;
  const visible = sessions.slice(start, start + PAGE_SIZE);

  useEffect(() => { setPage(0); }, [query, provider, snapshot.range]);
  useEffect(() => { setPage((current) => Math.min(current, pageCount - 1)); }, [pageCount]);
  const changePage = (next: number) => {
    setPage(next);
    ledger.current?.scrollIntoView?.({ block: "start" });
  };
  return (
    <div className="page-stack">
      <header className="report-heading session-toolbar">
        <SearchField label="Search sessions by project, model, or provider" value={query} onChange={setQuery} />
        <div className="report-segments" role="group" aria-label="Filter sessions by provider">
          <button onClick={() => setProvider(null)} aria-pressed={!provider}>All providers</button>
          {(Object.keys(PROVIDERS) as Provider[]).map((key) => (
            <button key={key} onClick={() => setProvider(key)} aria-pressed={provider === key}>
              <i className={`series series--${key}`} />{PROVIDERS[key].label}
            </button>
          ))}
        </div>
      </header>
      <section className="panel report-table sessions-panel" ref={ledger}>
        <div className="session-summary" aria-live="polite">
          <strong>{sessions.length} of {snapshot.sessions.length} sessions</strong>
          <span>{compact(totals.tokens)} tokens</span>
          <span>{money(totals.cost)} API equivalent</span>
        </div>
        <div className="report-columns session-header">
          <span>Project and model</span><span>Last active</span><span>Duration</span><span>Tokens</span><span>Spend</span>
        </div>
        {visible.map((session) => <SessionRow key={session.id} session={session} />)}
        {sessions.length === 0 ? <EmptyState label="No matching sessions" /> : null}
        {sessions.length > PAGE_SIZE ? (
          <nav className="session-pagination" aria-label="Session pages">
            <span aria-live="polite">{start + 1}–{start + visible.length} of {sessions.length} sessions</span>
            <div>
              <button onClick={() => changePage(currentPage - 1)} disabled={currentPage === 0}>Previous</button>
              <span>Page {currentPage + 1} of {pageCount}</span>
              <button onClick={() => changePage(currentPage + 1)} disabled={currentPage === pageCount - 1}>Next</button>
            </div>
          </nav>
        ) : null}
      </section>
    </div>
  );
}
