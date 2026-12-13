import { useState } from "react";
import { Diagnostics } from "./Diagnostics";
import { CustomAccentPicker } from "./CustomAccentPicker";
import { ACCENT_COLORS, customAccentVars, type AccentColor } from "@shared/settings";
import { BrandMark } from "@renderer/components/BrandMark";
import { ArrowUpRight, ChevronRight, CircleDollarSign, Database, HardDrive, Info, MonitorCog, Moon, RefreshCw, Sun } from "lucide-react";
import type { StatsSnapshot, ThemePreference } from "@shared/types";
import { CardTitle } from "@renderer/components/primitives/CardTitle";
import { Modal } from "@renderer/components/primitives/Modal";
import { ProviderMark } from "@renderer/components/ProviderMark";
import { SystemCheckIcon } from "@renderer/components/settings/SystemCheckIcon";
import { useSystemChecks } from "@renderer/hooks/useSystemChecks";
import { openPath, openUrl } from "@renderer/lib/bridge";
import { MenuBarSettings } from "./MenuBarSettings";
import { PricingSettings } from "./PricingSettings";

type AppearanceProps = { theme: ThemePreference; setTheme: (theme: ThemePreference) => void; accent: AccentColor; setAccent: (accent: AccentColor) => void; customAccent: string; setCustomAccent: (hex: string) => void };

function GeneralSettings({ theme, setTheme, accent, setAccent, customAccent, setCustomAccent }: AppearanceProps) {
  return (
    <div className="settings-layout">
      <section className="panel settings-card appearance-card">
        <div className="appearance-mode"><div><CardTitle>Appearance</CardTitle><p className="settings-intro">Choose how the dashboard and menu bar look.</p></div>
        <div className="theme-toggle">
          <button className={theme === "dark" ? "active" : ""} onClick={() => setTheme("dark")} aria-pressed={theme === "dark"}><Moon size={15} /> Dark</button>
          <button className={theme === "light" ? "active" : ""} onClick={() => setTheme("light")} aria-pressed={theme === "light"}><Sun size={15} /> Light</button>
          <button className={theme === "system" ? "active" : ""} onClick={() => setTheme("system")} aria-pressed={theme === "system"}><MonitorCog size={15} /> System</button>
        </div>
        </div>
        <div className="accent-heading"><strong>Accent color</strong><span>The Dock icon stays blue.</span></div>
        <div className="accent-options" role="group" aria-label="Color theme">
          {ACCENT_COLORS.map((color) => <button key={color} className="accent-option" data-accent={color} aria-pressed={accent === color} onClick={() => setAccent(color)}>
            <span className="accent-swatch"><BrandMark size={27} /></span>
            <span>{color}</span>
          </button>)}
          <button className="accent-option" data-accent="custom" aria-pressed={accent === "custom"} onClick={() => setAccent("custom")}>
            <span className="accent-swatch" style={{ background: `linear-gradient(145deg, ${customAccentVars(customAccent)["--brand-start"]}, ${customAccentVars(customAccent)["--brand-end"]})` }}><BrandMark size={27} /></span>
            <span>Custom</span>
          </button>
        </div>
        {accent === "custom" ? <CustomAccentPicker value={customAccent} onChange={setCustomAccent} /> : null}
      </section>
      {(!window.azulCode || window.azulCode.platform === "darwin") ? <MenuBarSettings /> : null}
    </div>
  );
}

function SourceSettings({ snapshot }: { snapshot: StatsSnapshot }) {
  const { snapshot: system, checking, reload } = useSystemChecks();
  return (
    <div className="settings-layout">
      <section className="panel settings-card">
        <div className="settings-section-head">
          <div><CardTitle>System check</CardTitle><p className="settings-intro">Check GitHub access and local command-line tools.</p></div>
          <button className="text-action" disabled={checking} onClick={() => void reload()}>
            <RefreshCw size={13} className={checking ? "spin" : ""} />Check again
          </button>
        </div>
        <div className="system-check-list">
          {system?.checks.map((check) => (
            <div className="system-check-row" key={check.id}>
              <SystemCheckIcon check={check} />
              <div className="system-check-name"><strong>{check.label}</strong><span>{check.version ?? check.command}</span></div>
              <div className="system-check-detail"><span className={`status-dot system-dot--${check.state}`} /><strong>{check.state === "ready" ? "Ready" : check.state === "action" ? "Action needed" : check.id === "git" ? "Optional" : "Not found"}</strong><small>{check.detail}</small></div>
              <button className="text-action system-check-help" onClick={() => openUrl(check.helpUrl)}>{check.state === "ready" ? "Docs" : check.state === "action" ? "Set up" : "Install"}<ArrowUpRight size={11} /></button>
            </div>
          )) ?? (checking
            ? <div className="system-check-loading"><RefreshCw className="spin" size={13} /> Checking this Mac…</div>
            : <div className="system-check-loading" role="alert">System check failed. Select Check again to retry.</div>)}
        </div>
        <div className="estimate-callout"><Info size={16} /><span>For Contributions, sign in with <strong>gh</strong> or launch azul-code with <strong>GH_TOKEN</strong>. Installing Git is optional.</span></div>
      </section>
      <section className="panel settings-card">
        <CardTitle>Data sources</CardTitle>
        <p className="settings-intro">azul-code reads usage metadata directly from the coding agents already installed on this Mac. Prompt text and tool output never enter the dashboard.</p>
        <div className="source-list">
          {snapshot.sources.map((source) => (
            <button className="source-row" key={source.provider} onClick={() => openPath(source.path)} disabled={!window.azulCode}>
              <ProviderMark provider={source.provider} />
              <div><strong>{source.label}</strong><span>{source.path}</span></div>
              <div className="source-detail"><span className={`status-dot status-dot--${source.state}`} /> <strong>{source.state}</strong><small>{source.detail}</small></div>
              <ChevronRight size={15} />
            </button>
          ))}
        </div>
      </section>
    </div>
  );
}

function EstimateSettings() {
  return (
    <div className="settings-layout">
      <PricingSettings />
      <section className="panel settings-card">
        <CardTitle>Estimate method</CardTitle>
        <div className="method-grid">
          <div><div className="method-icon"><Database size={17} /></div><strong>Usage metadata</strong><p>Input, cache read/write, output, and reasoning counts come from local provider transcripts.</p></div>
          <div><div className="method-icon"><CircleDollarSign size={17} /></div><strong>List prices</strong><p>Known models use standard public API token prices, kept current from models.dev unless you turn that off. Provider-reported cost wins when present.</p></div>
          <div><div className="method-icon"><HardDrive size={17} /></div><strong>On-device</strong><p>No account link, API key, analytics endpoint, or cloud database is required.</p></div>
        </div>
        <div className="estimate-callout"><Info size={16} /><span>API estimates and monthly subscription charges are separate.</span></div>
      </section>
    </div>
  );
}

const SECTIONS = ["General", "Sources", "Pricing", "Diagnostics"] as const;

export function SettingsSheet({ snapshot, onClose, ...appearance }: AppearanceProps & {
  snapshot: StatsSnapshot;
  onClose: () => void;
}) {
  const [tab, setTab] = useState<(typeof SECTIONS)[number]>("General");
  return (
    <Modal title="Settings" onClose={onClose}>
      <nav className="settings-tabs" aria-label="Settings sections">
        {SECTIONS.map((section) => (
          <button key={section} aria-current={tab === section ? "page" : undefined} onClick={() => setTab(section)}>
            {section}
          </button>
        ))}
      </nav>
      <div className="settings-content" key={tab}>
        {tab === "General" && <GeneralSettings {...appearance} />}
        {tab === "Sources" && <SourceSettings snapshot={snapshot} />}
        {tab === "Pricing" && <EstimateSettings />}
        {tab === "Diagnostics" && <Diagnostics />}
      </div>
    </Modal>
  );
}
