import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { demoSnapshot } from "@renderer/demo";
import * as bridge from "@renderer/lib/bridge";
import { SettingsSheet } from "./SettingsSheet";

it("runs system checks only in Sources and recovers from a failed check", async () => {
  const checks = vi.spyOn(bridge, "fetchSystemChecks").mockRejectedValueOnce(new Error("Unavailable"));
  render(
    <SettingsSheet snapshot={demoSnapshot("7d")} theme="dark" accent="blue" customAccent="#2266ff"
      setTheme={vi.fn()} setAccent={vi.fn()} setCustomAccent={vi.fn()} onClose={vi.fn()} />,
  );
  expect(screen.getByRole("button", { name: "General" })).toHaveAttribute("aria-current", "page");
  expect(checks).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole("button", { name: "Sources" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("System check failed");
  await userEvent.click(screen.getByRole("button", { name: "Check again" }));
  expect(await screen.findByText("GitHub access")).toBeInTheDocument();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Pricing" }));
  expect(screen.getByText("Estimate method")).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Diagnostics" }));
  expect(screen.getByText("Resource monitor")).toBeInTheDocument();
  checks.mockRestore();
});
