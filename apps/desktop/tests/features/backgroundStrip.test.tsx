import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, onTestFinished } from "vitest";
import { BACKGROUND_SPEC } from "../../src/bridge/fixture/background";
import type { FixtureBackend } from "../../src/bridge/fixture/FixtureBackend";
import { SPECS } from "../../src/bridge/fixture/sessions";
import { quietBackend, renderApp, sessionByName } from "../helpers";
import { layoutTranscript, scrollTranscript, transcript } from "../transcriptLayout";

/** The background scenario: a billing subagent (not a background task of the strip), a test run and an invoice subagent. */
const backgroundBackend = () => quietBackend({ specs: [...SPECS, BACKGROUND_SPEC] });
const NAME = "route-auth-audit";

async function open(backend: FixtureBackend, name = NAME) {
  const s = sessionByName(backend, name);
  const r = await renderApp(`/session/${s.host}/${s.id}`, backend);
  await screen.findByRole("heading", { name });
  return { ...r, s };
}
const commands = (b: FixtureBackend) => b.requests.filter((r) => r.method === "session.command").map((r) => (r.params as { command: { command: string; task_id?: string } }).command);
const strip = () => screen.getByTestId("background-strip");
const toggle = () => screen.getByTestId("background-strip-toggle");
const list = () => within(screen.getByTestId("background-strip-list"));
const rows = () => list().queryAllByTestId("background-strip-row");

describe("the background strip above the composer", () => {
  it("is hidden when the session has no background tasks, even with subagents", async () => {
    const runningOnly = quietBackend();
    const s2 = sessionByName(runningOnly, "docs-search-index");
    runningOnly.patchSession(s2.host, s2.id, {
      subagents: [{ call_id: "c-only", name: "Agent", subagent_type: "Explore", description: "Scan docs", started_at_ms: Date.now() - 5_000, running: true, tool_calls: 1 }],
    });
    await open(runningOnly, "docs-search-index");
    await screen.findByTestId("subagent-strip");
    expect(screen.queryByTestId("background-strip")).toBeNull();
  });

  it("is hidden in a session with no tasks at all", async () => {
    await open(quietBackend(), "docs-search-index");
    expect(screen.getByRole("textbox", { name: "Message" })).toBeInTheDocument();
    expect(screen.queryByTestId("background-strip")).toBeNull();
  });

  it("sits directly above the subagent strip", async () => {
    await open(backgroundBackend());
    await screen.findByTestId("subagent-strip");
    const bg = strip();
    const sub = screen.getByTestId("subagent-strip");
    expect(bg.parentElement!.nextElementSibling).toBe(sub.parentElement);
  });

  it("counts running and finished tasks, lists them running first, and filters Active / Finished / All", async () => {
    const user = userEvent.setup();
    const backend = backgroundBackend();
    const { s } = await open(backend);
    act(() => {
      backend.work(s.host, s.id).startTask({ task_id: "t-build", kind: "local_bash", description: "pnpm build", call_id: "c-build" });
      backend.work(s.host, s.id).endTask("task-suite", "completed", "52 passed");
    });
    await waitFor(() => expect(toggle()).toHaveTextContent("Background · 1 working · 1 finished"));
    expect(toggle()).toHaveAttribute("aria-expanded", "false");
    await user.click(toggle());
    // Defaults to Active while anything runs.
    const filter = (name: string) => within(strip()).getByRole("button", { name });
    expect(filter("Active")).toHaveAttribute("aria-pressed", "true");
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toHaveTextContent("pnpm build");
    expect(rows()[0]).toHaveTextContent("Running");
    expect(rows()[0]).toHaveAttribute("data-running");
    // Finished shows the one that ended, with its state.
    await user.click(filter("Finished"));
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toHaveTextContent("pnpm test --run");
    expect(rows()[0]).toHaveTextContent("Done");
    expect(rows()[0]).not.toHaveAttribute("data-running");
    // All lists both, running first.
    await user.click(filter("All"));
    expect(rows()).toHaveLength(2);
    expect(rows()[0]).toHaveTextContent("pnpm build");
    expect(rows()[1]).toHaveTextContent("pnpm test --run");
  });

  it("shows the subagents' tasks only in the subagent strip: no subagent is listed here", async () => {
    const user = userEvent.setup();
    await open(backgroundBackend());
    await user.click(toggle());
    await user.click(within(strip()).getByRole("button", { name: "All" }));
    expect(rows()).toHaveLength(1);
    expect(list().queryByText("Audit the billing routes")).toBeNull();
    expect(list().queryByText("Audit the invoice routes")).toBeNull();
  });

  it("a failed task says so; a stopped one says Stopped and is not shown as failed", async () => {
    const user = userEvent.setup();
    const backend = backgroundBackend();
    const { s } = await open(backend);
    act(() => {
      backend.work(s.host, s.id).startTask({ task_id: "t-lint", kind: "local_bash", description: "pnpm lint", call_id: "c-lint" });
      backend.work(s.host, s.id).endTask("t-lint", "failed");
      backend.work(s.host, s.id).endTask("task-suite", "stopped");
    });
    // Nothing else runs in the background: both tasks ended, so the header counts two finished and none working.
    await waitFor(() => expect(toggle()).toHaveTextContent("Background · 2 finished"));
    expect(toggle()).not.toHaveTextContent("working");
    await user.click(toggle());
    await user.click(within(strip()).getByRole("button", { name: "All" }));
    expect(rows().find((r) => r.textContent?.includes("pnpm lint"))).toHaveTextContent("Failed");
    expect(rows().find((r) => r.textContent?.includes("pnpm test --run"))).toHaveTextContent("Stopped");
  });

  it("Stop calls stop_task for a running task of a Claude session, and is not offered once it ended", async () => {
    const user = userEvent.setup();
    const backend = backgroundBackend();
    const { s } = await open(backend);
    expect(sessionByName(backend, NAME).snap.capabilities.stop_task).toBe(true);
    await user.click(toggle());
    await user.click(within(strip()).getByRole("button", { name: "All" }));
    await user.click(screen.getByRole("button", { name: "Stop task pnpm test --run" }));
    await waitFor(() => expect(backend.snapshot(s.host, s.id).tasks.find((t) => t.task_id === "task-suite")?.running).toBe(false));
    expect(commands(backend)).toEqual([{ command: "stop_task", task_id: "task-suite" }]);
    await waitFor(() => expect(rows()[0]).toHaveTextContent("Stopped"));
    expect(screen.queryByRole("button", { name: "Stop task pnpm test --run" })).toBeNull();
  });

  it("Stop is absent for an agent without the stop_task capability; the row still shows the task", async () => {
    const user = userEvent.setup();
    const backend = backgroundBackend();
    const s = sessionByName(backend, NAME);
    backend.patchSession(s.host, s.id, { capabilities: { ...s.snap.capabilities, stop_task: false } });
    await open(backend);
    await user.click(toggle());
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toHaveTextContent("pnpm test --run");
    expect(screen.queryByRole("button", { name: /^Stop / })).toBeNull();
  });

  it("clicking a row shows the tool call that started the task in the transcript", async () => {
    const user = userEvent.setup();
    onTestFinished(layoutTranscript());
    await open(backgroundBackend());
    await user.click(toggle());
    // Scrolled to the top, the call that started the test run is below the view.
    scrollTranscript(0);
    expect(transcript().scrollTop).toBe(0);
    await user.click(screen.getByRole("button", { name: "Show pnpm test --run in the transcript" }));
    // The transcript moved to the call's row: its position is past the view's top.
    await waitFor(() => expect(transcript().scrollTop).toBeGreaterThan(0));
  });

  it("a task whose call the transcript does not hold says so, and opens nothing", async () => {
    const user = userEvent.setup();
    const backend = backgroundBackend();
    const { s } = await open(backend);
    act(() => backend.work(s.host, s.id).startTask({ task_id: "t-ghost", kind: "local_bash", description: "pnpm e2e", call_id: "c-ghost" }));
    await user.click(toggle());
    await user.click(await screen.findByRole("button", { name: "Show pnpm e2e in the transcript" }));
    expect(await screen.findByText("Tool call not in this transcript")).toBeInTheDocument();
  });

  it("a task with no call id has no jump", async () => {
    const user = userEvent.setup();
    const backend = backgroundBackend();
    const { s } = await open(backend);
    act(() => backend.work(s.host, s.id).startTask({ task_id: "t-nocall", kind: "local_bash", description: "pnpm watch" }));
    await user.click(toggle());
    await user.click(within(strip()).getByRole("button", { name: "All" }));
    expect(rows().find((r) => r.textContent?.includes("pnpm watch"))).toBeDefined();
    expect(screen.queryByRole("button", { name: "Show pnpm watch in the transcript" })).toBeNull();
  });

  it("the sidebar no longer lists background tasks: the work is in the strip, once", async () => {
    await open(backgroundBackend());
    const aside = screen.getByRole("complementary", { name: "Session details" });
    expect(within(aside).queryByTestId("side-tasks")).toBeNull();
    expect(within(aside).queryByTestId("side-task")).toBeNull();
    expect(within(aside).queryByText(/Background tasks ·/)).toBeNull();
    expect(within(aside).queryByText("pnpm test --run")).toBeNull();
  });

  it("keeps its open state and filter while the session's tasks change", async () => {
    const user = userEvent.setup();
    const backend = backgroundBackend();
    const { s } = await open(backend);
    await user.click(toggle());
    await user.click(within(strip()).getByRole("button", { name: "All" }));
    act(() => backend.work(s.host, s.id).startTask({ task_id: "t-more", kind: "local_bash", description: "pnpm e2e", call_id: "c-more" }));
    await waitFor(() => expect(rows()).toHaveLength(2));
    expect(toggle()).toHaveAttribute("aria-expanded", "true");
    expect(within(strip()).getByRole("button", { name: "All" })).toHaveAttribute("aria-pressed", "true");
  });
});
