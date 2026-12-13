import { render, screen, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { demoSnapshot } from "@renderer/demo";
import { PlansPage } from "./PlansPage";

it("keeps provider limits visible when the selected period has no local activity", () => {
  const snapshot = demoSnapshot("7d");
  const { rerender } = render(<PlansPage snapshot={snapshot} connectingClaude={false} onConnectClaude={vi.fn()} />);
  const local = screen.getByRole("region", { name: "Local usage by provider" });
  expect(within(local).getByText("OpenCode")).toBeInTheDocument();
  const limits = screen.getAllByRole("progressbar").map((bar) => bar.getAttribute("aria-valuenow"));
  rerender(<PlansPage snapshot={{ ...snapshot, range: "30d", providers: [] }} connectingClaude={false} onConnectClaude={vi.fn()} />);
  expect(screen.getByText("30 days")).toBeInTheDocument();
  expect(local).toHaveTextContent("No local usage in this range");
  expect(screen.getAllByRole("progressbar").map((bar) => bar.getAttribute("aria-valuenow"))).toEqual(limits);
});
