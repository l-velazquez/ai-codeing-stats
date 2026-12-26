import { fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import type * as Bridge from "@renderer/lib/bridge";
import type * as Motion from "motion/react";

let reduceMotion = false;
const calls: string[] = [];

vi.mock("motion/react", async (original) => ({
  ...(await original<typeof Motion>()),
  useReducedMotion: () => reduceMotion,
}));

vi.mock("@renderer/lib/bridge", async (original) => {
  const bridge = await original<typeof Bridge>();
  return {
    ...bridge,
    scan: (...args: Parameters<typeof bridge.scan>) => {
      if (args[1]) calls.push("scan");
      return bridge.scan(...args);
    },
    fetchGithubMonth: (...args: Parameters<typeof bridge.fetchGithubMonth>) => {
      if (args[1]) calls.push("github");
      return bridge.fetchGithubMonth(...args);
    },
  };
});

vi.stubGlobal("__APP_VERSION__", "test");
const { default: App } = await import("./App");

const pages = () => document.querySelectorAll<HTMLElement>(".page-content");
const section = (name: string) =>
  within(screen.getByRole("navigation", { name: "Sections" })).getByRole("button", { name: new RegExp(`^${name}`) });

/** fireEvent, not userEvent: nothing may wait between the click and the check. */
const open = (name: string) => fireEvent.click(section(name));

async function renderApp() {
  render(<App />);
  await vi.waitFor(() => expect(pages()).toHaveLength(1));
  return document.querySelector<HTMLElement>(".content-scroll")!;
}

beforeEach(() => {
  reduceMotion = false;
  calls.length = 0;
});

it("mounts the next page on the click, without waiting for the old one to leave", async () => {
  await renderApp();
  open("Sessions");
  expect(screen.getByRole("textbox", { name: /Search sessions/ })).toBeInTheDocument();
  expect(pages()).toHaveLength(1);
  // Still fades in.
  expect(pages()[0]).toHaveStyle({ opacity: "0" });
});

it("shows the next page at full opacity straight away under reduced motion", async () => {
  reduceMotion = true;
  await renderApp();
  open("Sessions");
  expect(screen.getByRole("textbox", { name: /Search sessions/ })).toBeInTheDocument();
  expect(pages()[0]).not.toHaveStyle({ opacity: "0" });
});

it("starts the next page at the top, and leaves the open page where it is", async () => {
  const scroll = await renderApp();
  scroll.scrollTop = 400;
  open("Overview");
  expect(scroll.scrollTop).toBe(400);
  open("Sessions");
  expect(scroll.scrollTop).toBe(0);
});

it("ends on the last page clicked, with only that page mounted", async () => {
  await renderApp();
  const overview = pages()[0];
  for (const name of ["Sessions", "Projects", "Overview"]) open(name);
  expect(pages()).toHaveLength(1);
  expect(pages()[0]).not.toBe(overview);
  expect(document.querySelector(".overview-hero")).toBeInTheDocument();
  expect(section("Overview")).toHaveAttribute("aria-current", "page");
});

it("keeps keyboard focus on the sidebar button that was used", async () => {
  await renderApp();
  section("Models").focus();
  open("Models");
  expect(section("Models")).toHaveFocus();
});

it("hands the refresh button over with the page", async () => {
  await renderApp();
  open("Contributions");
  const github = screen.getByRole("button", { name: "Refresh contributions" });
  await vi.waitFor(() => expect(github).toBeEnabled());
  fireEvent.click(github);
  expect(calls).toEqual(["github"]);

  open("Models");
  const models = screen.getByRole("button", { name: "Refresh models" });
  await vi.waitFor(() => expect(models).toBeEnabled());
  fireEvent.click(models);
  expect(calls).toEqual(["github", "scan"]);
});
