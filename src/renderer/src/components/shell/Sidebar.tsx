import { BrandMark } from "../BrandMark";
import { HardDrive, Settings } from "lucide-react";
import type { StatsSnapshot } from "../../../../shared/types";
import { NAVIGATION, PAGES, type PageId } from "../../app/routes";
import { ProviderMark } from "../ProviderMark";
import { shortcutLabel, shortcutSpoken } from "../../lib/platform";

export const SIDEBAR_ID = "app-sidebar";

export function Sidebar({
  page,
  onNavigate,
  snapshot,
  onOpenSettings,
  collapsed,
}: {
  page: PageId;
  onNavigate: (page: PageId) => void;
  snapshot: StatsSnapshot | null;
  onOpenSettings: () => void;
  collapsed: boolean;
}) {
  return (
    // Kept mounted so hiding it can animate, and inert while hidden so neither
    // Tab nor a screen reader can reach a pane that is off screen. The inner
    // wrapper holds the layout width, so the content slides out intact instead
    // of reflowing as the column closes.
    <aside className="sidebar" id={SIDEBAR_ID} inert={collapsed}>
      <div className="sidebar-inner">
        <div className="sidebar-brand">
          <div className="brand-mark"><BrandMark size={23} /></div>
          <strong>azul-code</strong>
        </div>

        <nav aria-label="Sections">
          {NAVIGATION.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              className={page === id ? "active" : ""}
              onClick={() => onNavigate(id)}
              aria-current={page === id ? "page" : undefined}
            >
              <Icon size={16} />
              <span>{label}</span>
              {id === "sessions" && snapshot ? <small>{snapshot.sessions.length}</small> : null}
            </button>
          ))}
        </nav>

        <div className="sidebar-spacer" />

        {snapshot ? (
          <section className="source-health" aria-label="Local sources">
            <h2><HardDrive size={14} /> Local sources</h2>
            {snapshot.sources.map((source) => (
              <div key={source.provider} title={source.detail}>
                <ProviderMark provider={source.provider} small />
                {source.label}
                <span className={`status-dot status-dot--${source.state}`} role="img" aria-label={source.state} />
              </div>
            ))}
          </section>
        ) : null}

        <button
          className="settings-launcher"
          onClick={onOpenSettings}
          aria-label={`Settings (${shortcutSpoken("comma")})`}
          title={`Settings  ${shortcutLabel(",")}`}
        >
          <Settings size={15} /><span>Settings</span><kbd>{shortcutLabel(",")}</kbd>
        </button>
      </div>
    </aside>
  );
}
