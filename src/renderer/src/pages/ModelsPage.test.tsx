import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it } from "vitest";
import { demoSnapshot } from "@renderer/demo";
import { ModelsPage } from "./ModelsPage";

it("ranks models without changing the snapshot and keeps explicit selections when sorting", async () => {
  const snapshot = demoSnapshot("30d");
  render(<ModelsPage snapshot={snapshot} />);
  const ranking = within(screen.getByRole("region", { name: "Model ranking" }));
  const detail = screen.getByRole("complementary", { name: "Selected model" });
  expect(detail).toHaveTextContent("Claude Opus 5");
  await userEvent.click(ranking.getByRole("button", { name: "Tokens" }));
  expect(detail).toHaveTextContent("GPT 5.6 Sol");
  expect(snapshot.models[0]?.model).toBe("claude-opus-5");
  await userEvent.click(ranking.getByText("Claude Opus 5"));
  await userEvent.click(ranking.getByRole("button", { name: "Sessions" }));
  expect(detail).toHaveTextContent("Claude Opus 5");
  expect(detail).toHaveTextContent("$105.20");
});

it("clears stale details when the selected model disappears", async () => {
  const snapshot = demoSnapshot("30d");
  const { rerender } = render(<ModelsPage snapshot={snapshot} />);
  await userEvent.click(screen.getByText("GPT 5.6 Sol"));
  rerender(<ModelsPage snapshot={{ ...snapshot, models: snapshot.models.slice(0, 1) }} />);
  expect(screen.getByRole("complementary")).toHaveTextContent("Claude Opus 5");
  rerender(<ModelsPage snapshot={{ ...snapshot, models: [] }} />);
  expect(screen.queryByRole("complementary")).not.toBeInTheDocument();
  expect(screen.getByText("No model usage in this range")).toBeInTheDocument();
});
