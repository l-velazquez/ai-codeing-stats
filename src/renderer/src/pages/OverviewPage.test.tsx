import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { demoSnapshot } from "@renderer/demo";
import { UsageChart } from "@renderer/components/UsageChart";
import { ModelRow } from "@renderer/components/data/ModelRow";
import { money } from "@renderer/format";
import { ActivityCalendar } from "@renderer/components/data/ActivityCalendar";
import { OverviewPage } from "./OverviewPage";

it("highlights a provider without filtering the total or removing other providers", async () => {
  const snapshot = demoSnapshot("30d");
  render(
    <OverviewPage snapshot={snapshot} navigate={vi.fn()} github={{ state: "setup", days: [] }}
      dailyCost={new Map()} connectingClaude={false} onConnectClaude={vi.fn()} />,
  );
  const spend = screen.getByRole("region", { name: "API-equivalent spend" });
  const codex = within(spend).getByRole("button", { name: /Codex/ });
  const total = money(snapshot.summary.cost);
  await userEvent.click(codex);
  expect(codex).toHaveAttribute("aria-pressed", "true");
  expect(spend.querySelector(".spend-total")).toHaveTextContent(total);
  expect(spend.querySelector("rect.series--claude")).toHaveAttribute("opacity", "0.18");
  await userEvent.click(codex);
  expect(codex).toHaveAttribute("aria-pressed", "false");
  expect(spend.querySelector("rect.series--claude")).toHaveAttribute("opacity", "1");
});

it("exposes local calendar dates and per-provider costs when inspecting days", async () => {
  const data = [
    { date: "2026-01-31", cost: 3, sessions: 1, tokens: 100, byProvider: { codex: 2, claude: 1, opencode: 0 } },
    { date: "2026-02-01", cost: 0, sessions: 0, tokens: 0, byProvider: { codex: 0, claude: 0, opencode: 0 } },
  ];
  const { rerender } = render(<UsageChart data={data} highlight={null} />);
  await userEvent.tab();
  const cursor = screen.getByRole("slider", { name: "Inspect daily spend" });
  expect(cursor).toHaveFocus();
  expect(cursor).toHaveAttribute("aria-valuetext", expect.stringContaining("Feb 1, $0.00"));
  fireEvent.change(cursor, { target: { value: "0" } });
  expect(cursor).toHaveAttribute("aria-valuetext", "Jan 31, $3.00, 1 session. Codex $2.00, Claude Code $1.00");
  expect(screen.getByRole("img")).toHaveAccessibleName(/Peak \$3.00/);
  rerender(<UsageChart data={[]} highlight={null} />);
  expect(screen.queryByRole("slider")).not.toBeInTheDocument();
  expect(screen.getByText("No recorded usage in this range")).toBeInTheDocument();
});

it("counts activity within the 84 displayed days even on All", () => {
  const snapshot = demoSnapshot("all");
  const daily = snapshot.daily.map((day, index) => ({ ...day, sessions: index === 0 || index === 80 ? 1 : 0 }));
  render(<ActivityCalendar snapshot={{ ...snapshot, daily }} />);
  expect(screen.getByText("1 active day")).toBeInTheDocument();
});

it("draws the cache efficiency bar from the displayed rate even when spend is zero", () => {
  const model = demoSnapshot("7d").models[0];
  const tokens = { ...model.tokens, cachedInput: 75, uncachedInput: 25, cacheWrite5m: 0, cacheWrite1h: 0 };
  const { container } = render(<ModelRow model={{ ...model, cost: 0, tokens }} />);
  expect(screen.getByText("75% cached")).toBeInTheDocument();
  expect(container.querySelector(".mini-bar i")).toHaveStyle({ width: "75%" });
});
