import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type { DriverInventory, SessionSnapshot } from "../../src/bridge/wire";
import { driverVersionState, sessionModesState, sessionModelsState, sessionVersionState } from "../../src/state";
import { modelChoice } from "../../src/state/domain";
import { hold, renderApp, sessionByName, quietBackend } from "../helpers";

async function open(name: string, backend = quietBackend()) {
  const s = sessionByName(backend, name);
  const r = await renderApp(`/session/${s.host}/${s.id}`, backend);
  await screen.findByRole("heading", { name });
  return { ...r, s };
}

describe("Session view", () => {
  it("renders markdown, collapsed thinking, tool calls, subagent and inline gates", async () => {
    const user = userEvent.setup();
    await open("migrate-auth-middleware");
    expect(await screen.findByText(/find every place that reads/)).toBeInTheDocument();
    expect(document.querySelector(".msg-ai code")?.textContent).toBe("req.session"); // inline `code` rendered
    const think = screen.getByRole("button", { name: /Thinking/ });
    expect(think).toHaveAttribute("aria-expanded", "false");
    await user.click(think);
    expect(screen.getByText(/I need to find every place/)).toBeInTheDocument();
    expect(screen.getByTestId("subagent")).toHaveTextContent("Subagent · Explore");
    const grep = screen.getByRole("button", { name: /Grep/ });
    await user.click(grep);
    expect(document.querySelector(".tool-b")?.textContent).toContain("routes/login.ts:22");
    // The Edit and the failing Bash that follow the subagent are one run of tool calls: open it first.
    const run = screen.getByRole("button", { name: /2 tool calls.*1 failed/ });
    expect(run).toHaveAttribute("aria-expanded", "false");
    await user.click(run);
    await user.click(screen.getByRole("button", { name: /Edit apps\/api\/src\/server.ts/ }));
    expect(screen.getByTestId("tool-diff")).toBeInTheDocument();
    expect(within(document.querySelector(".run-b") as HTMLElement).getByRole("button", { name: /Bash.*failed/ })).toBeInTheDocument();
    expect(screen.getByText(/Question from Claude Code/)).toBeInTheDocument();
    expect(screen.getByText(/Permission needed · Bash/)).toBeInTheDocument();
    expect(screen.getByText("Waiting for you · 1 permission, 1 question")).toBeInTheDocument();
    expect(screen.getByText(/Plan · 3 of 6/i)).toBeInTheDocument();
  });

  it("unloaded_snapshot_shows_no_gate_and_catching_up", async () => {
    const backend = quietBackend();
    // The same session as above (it has a permission and a question pending), but its snapshot is still being rebuilt.
    const m = sessionByName(backend, "migrate-auth-middleware");
    backend.patchSession(m.host, m.id, { loaded: false });
    await open("migrate-auth-middleware", backend);
    expect((await screen.findAllByText(/find every place that reads/)).length).toBeGreaterThan(0);
    expect(screen.getByText("Catching up")).toBeInTheDocument();
    expect(screen.queryByText(/Waiting for you/)).toBeNull();
    expect(screen.queryByText(/Question from Claude Code/)).toBeNull();
    expect(screen.queryByText(/Permission needed · Bash/)).toBeNull();
  });

  it("terminal tab is honest when the host cannot give a terminal", async () => {
    const user = userEvent.setup();
    const backend = quietBackend();
    hold(backend, "pty.list").failAll({ code: "unsupported", message: "Terminals need the Marsad helper on a real host." });
    await open("docs-search-index", backend);
    await user.click(screen.getByRole("tab", { name: "Terminal" }));
    expect(await screen.findByText("Terminal not available")).toBeInTheDocument();
    expect(screen.getByText(/need the Marsad helper/)).toBeInTheDocument();
  });

  it("composer: slash menu comes from the snapshot, mode and model pickers too, and sending fires a prompt", async () => {
    const user = userEvent.setup();
    const { backend, s } = await open("docs-search-index");
    const box = screen.getByRole("textbox", { name: "Message" });
    await user.type(box, "/");
    const list = screen.getByRole("listbox", { name: "Slash commands" });
    expect(within(list).getAllByRole("option").map((o) => o.textContent)).toEqual(expect.arrayContaining([expect.stringContaining("/init")]));
    await user.clear(box);
    await user.click(screen.getByRole("button", { name: /Mode: Build/ }));
    expect(screen.getByRole("option", { name: /Plan/ })).toBeInTheDocument();
    await user.keyboard("{Escape}");
    await user.type(box, "add a sitemap{Enter}");
    await waitFor(() => expect(backend.requests.some((r) => (r.params as { command?: { text?: string } })?.command?.text === "add a sitemap")).toBe(true));
    expect(await screen.findByText("add a sitemap")).toBeInTheDocument();
    expect(box).toHaveValue("");
    // the scripted agent replies and the session finishes
    expect(await screen.findByText(/Nothing else needs your attention/, undefined, { timeout: 3000 })).toBeInTheDocument();
    void s;
  });

  it("reports only what the snapshot carries: an absent model list, mode or version is Not reported, never loading", async () => {
    const snap = (over: Partial<SessionSnapshot> = {}): SessionSnapshot =>
      ({
        phase: { state: "starting" },
        capabilities: { set_model: true, set_mode: true } as SessionSnapshot["capabilities"],
        available_models: [],
        available_modes: [],
        cli_version: null,
        native_session_id: null,
        model: null,
        turns_completed: 0,
        turn: null,
        ...over,
      }) as SessionSnapshot;

    // The snapshot has no "still arriving" signal: a live, capable session with nothing yet is not_reported, not loading.
    expect(sessionModelsState(snap())).toBe("not_reported");
    expect(sessionModesState(snap())).toBe("not_reported");
    expect(sessionVersionState(snap())).toBe("not_reported");
    expect(sessionModelsState(snap({ available_models: [{ id: "m1", display_name: "m1", description: "", is_default: true }] }))).toBe("ready");
    expect(sessionVersionState(snap({ cli_version: "2.1.4" }))).toBe("ready");

    // Driver inventory version state
    const drv = (over: Partial<DriverInventory> = {}): DriverInventory =>
      ({ installed: false, version: null, refreshing: true, refreshed_at_ms: 0, probes: [], ...over }) as DriverInventory;
    expect(driverVersionState(drv(), true)).toEqual({ kind: "loading" });
    expect(driverVersionState(drv({ installed: true }), true)).toEqual({ kind: "loading" });
    expect(driverVersionState(drv({ installed: true, refreshing: false, probes: [{ kind: "version", ok: true, duration_ms: 10 }] }), true)).toEqual({ kind: "not_reported" });
    expect(driverVersionState(drv({ installed: true, version: "2.1.4" }), true)).toEqual({ kind: "ready", version: "2.1.4" });
    expect(driverVersionState(drv({ refreshing: false, refreshed_at_ms: 100 }), true)).toEqual({ kind: "not_installed" });

    // Rendered UI: no loading chips in the composer, and Config says Not reported for what the snapshot lacks.
    const backend = quietBackend();
    const s = sessionByName(backend, "docs-search-index");
    backend.patchSession(s.host, s.id, { phase: { state: "starting" }, available_models: [], available_modes: [], cli_version: null, model: null, mode: null, native_session_id: null, turns_completed: 0 });
    const user = userEvent.setup();
    await open("docs-search-index", backend);
    expect(screen.queryByText(/loading…/)).toBeNull();
    expect(screen.queryByTestId("composer-modes-loading")).toBeNull();
    expect(screen.queryByTestId("composer-models-loading")).toBeNull();
    expect(screen.queryByTestId("session-version-loading")).toBeNull();

    await user.click(screen.getByRole("tab", { name: "Config" }));
    expect(screen.getByRole("button", { name: "Model: Not reported" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Mode: Not reported" })).toBeInTheDocument();
  });

  it("slow_start_shows_still_starting", async () => {
    const hint = "No response from the agent yet — it may be loading a long conversation. Stop the session if it's stuck.";
    const backend = quietBackend();
    const s = sessionByName(backend, "docs-search-index");
    backend.patchSession(s.host, s.id, { phase: { state: "starting" }, slow_start: false });
    const r = await open("docs-search-index", backend);
    expect(screen.getByText("Starting")).toBeInTheDocument();
    expect(screen.queryByText("Still starting…")).toBeNull();
    r.unmount();

    backend.patchSession(s.host, s.id, { phase: { state: "starting" }, slow_start: true });
    await renderApp(`/session/${s.host}/${s.id}`, backend);
    await screen.findByRole("heading", { name: "docs-search-index" });
    const word = await screen.findByText("Still starting…");
    expect(word.closest("[title]")).toHaveAttribute("title", hint);
    expect(screen.queryByText("Starting")).toBeNull();
    expect(screen.getByRole("button", { name: /End session/ })).toBeEnabled();
  });

  it("model_shown_as_reported_no_alias: the current model is shown as the CLI reports it, never matched to a listed alias", () => {
    const model = (id: string) => ({ id, display_name: id, description: "", is_default: false });
    const snap = (over: Partial<SessionSnapshot>) => ({ available_models: [model("haiku"), model("default")], model: null, ...over }) as SessionSnapshot;
    // A reported id that the list does not name is selected as reported and offered on its own; no alias is picked for it.
    const resolved = modelChoice(snap({ model: "claude-haiku-5-5" }));
    expect(resolved.value).toBe("claude-haiku-5-5");
    expect(resolved.options[0]).toMatchObject({ value: "claude-haiku-5-5", label: "claude-haiku-5-5" });
    expect(resolved.options.map((o) => o.value)).toEqual(["claude-haiku-5-5", "haiku", "default"]);
    // A reported id that the list names is selected as it is.
    expect(modelChoice(snap({ model: "haiku" })).value).toBe("haiku");
    // Nothing reported: nothing selected, the list as the CLI gave it.
    expect(modelChoice(snap({ model: null })).value).toBeUndefined();
    expect(modelChoice(snap({ model: null })).options.map((o) => o.value)).toEqual(["haiku", "default"]);
  });
});
