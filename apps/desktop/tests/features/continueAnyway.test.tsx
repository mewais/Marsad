// APIs exercised: FixtureBackend sessions.continue (with and without takeover) and the Inbox/Session
// actions that surface continue and takeover affordances for foreign sessions.
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import type { FixtureBackend } from "../../src/bridge/fixture/FixtureBackend";
import { FIXTURE_HOSTS } from "../../src/bridge/fixture/catalog";
import { MOVED_SPECS, PLACED_SPECS, UNKNOWN_SPECS } from "../../src/bridge/fixture/placed";
import { SPECS, type Spec } from "../../src/bridge/fixture/sessions";
import type { HostEntry, SessionSnapshot } from "../../src/bridge/wire";
import { quietBackend, renderApp, sessionByName } from "../helpers";

const requests = (b: FixtureBackend, method: string) => b.requests.filter((r) => r.method === method);
const row = (key: string) => document.querySelector(`[data-session="${key}"]`) as HTMLElement;
const takeoverText = (where: string) =>
  `This session may still be running on ${where}. Continuing here takes it over: until that machine notices, two agents may work on the same conversation and files. Continue?`;

const entryOf = (backend: FixtureBackend, host: string, id: string) =>
  (backend as unknown as { hosts: Map<string, { sessions: Map<string, { snap: SessionSnapshot }> }> }).hosts.get(host)!.sessions.get(id)!;

/** The fixture with the sessions of the host's other nodes and the ones from machines sharing its home. */
const placedBackend = () => quietBackend({ specs: [...SPECS, ...PLACED_SPECS, ...UNKNOWN_SPECS] });

afterEach(() => cleanup());

describe("continue anyway, exit reason and short placement status", () => {
  it("continue_anyway_requires_confirm_and_sends_takeover", async () => {
    const user = userEvent.setup();
    const backend = placedBackend();
    const s = sessionByName(backend, "narval-training-sweep");
    const { history } = await renderApp(`/session/${s.host}/${s.id}`, backend);
    await screen.findByRole("heading", { name: "narval-training-sweep" });

    // Nothing is sent until it is confirmed.
    await user.click(screen.getByRole("button", { name: "Continue here anyway…" }));
    const dlg = await screen.findByRole("dialog");
    expect(within(dlg).getByText(takeoverText("narval2"))).toBeInTheDocument();
    await user.click(within(dlg).getByRole("button", { name: "Cancel" }));
    expect(requests(backend, "sessions.continue")).toHaveLength(0);

    await user.click(screen.getByRole("button", { name: "Continue here anyway…" }));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Continue here" }));
    await waitFor(() => expect(requests(backend, "sessions.continue")).toHaveLength(1));
    expect(requests(backend, "sessions.continue")[0].params).toEqual({ id: s.id, takeover: true });
    // Like Continue, the app follows the successor the reply names.
    await waitFor(() => expect(history.store.get()).not.toBe(`/session/${s.host}/${s.id}`));
    expect(history.store.get()).toMatch(new RegExp(`^/session/${s.host}/fxcont`));

    // The inbox row of a session from another machine offers it too, through the same confirmation.
    cleanup();
    const other = placedBackend();
    const u = sessionByName(other, "shared-home-unnamed");
    await renderApp("/inbox", other);
    await user.click(within(row(u.key)).getByRole("button", { name: "Continue here anyway…" }));
    const d2 = await screen.findByRole("dialog");
    expect(within(d2).getByText(takeoverText("another machine"))).toBeInTheDocument();
    await user.click(within(d2).getByRole("button", { name: "Continue here" }));
    await waitFor(() => expect(requests(other, "sessions.continue").map((q) => q.params)).toEqual([{ id: u.id, takeover: true }]));
  });

  it("plain_continue_sends_takeover_false", async () => {
    const user = userEvent.setup();
    const backend = placedBackend();
    const s = sessionByName(backend, "narval-bench-notes");
    await renderApp("/inbox", backend);
    expect(within(row(s.key)).queryByRole("button", { name: "Continue here anyway…" })).toBeNull();
    await user.click(within(row(s.key)).getByRole("button", { name: "Continue here" }));
    await waitFor(() => expect(requests(backend, "sessions.continue").map((q) => q.params)).toEqual([{ id: s.id, takeover: false }]));
  });

  it("stopped_elsewhere_with_no_verdict_offers_dangerous_continue_anyway", async () => {
    const user = userEvent.setup();
    const backend = placedBackend();
    const s = sessionByName(backend, "narval-bench-notes");
    const entry = entryOf(backend, s.host, s.id);
    entry.snap = {
      ...entry.snap,
      placement: "stopped_elsewhere",
      node: { key: "narval", hostname: "narval" },
      continuable: false,
      not_continuable: null,
    };

    await renderApp("/inbox", backend);
    const r = row(s.key);
    const takeover = within(r).getByRole("button", { name: "Continue anyway…" });
    expect(takeover).toHaveClass("warn");
    expect(within(r).queryByRole("button", { name: "Continue here" })).toBeNull();

    await user.click(takeover);
    const dlg = await screen.findByRole("dialog");
    expect(within(dlg).getByText(/can't confirm the conversation was saved/i)).toBeInTheDocument();
    expect(within(dlg).getByText(/resumes it here/i)).toBeInTheDocument();
    expect(within(dlg).getByText(/agent will report an error/i)).toBeInTheDocument();
    await user.click(within(dlg).getByRole("button", { name: "Continue here" }));
    await waitFor(() =>
      expect(requests(backend, "sessions.continue").map((q) => q.params)).toEqual([{ id: s.id, takeover: true }]),
    );
  });

  it("positively_continuable_foreign_session_keeps_plain_continue", async () => {
    const user = userEvent.setup();
    const backend = placedBackend();
    const s = sessionByName(backend, "narval-bench-notes");
    await renderApp("/inbox", backend);
    const r = row(s.key);
    expect(within(r).getByRole("button", { name: "Continue here" })).toBeInTheDocument();
    expect(within(r).queryByRole("button", { name: "Continue anyway…" })).toBeNull();
    await user.click(within(r).getByRole("button", { name: "Continue here" }));
    await waitFor(() =>
      expect(requests(backend, "sessions.continue").map((q) => q.params)).toEqual([{ id: s.id, takeover: false }]),
    );
  });

  it("exit_reason_shown", async () => {
    const backend = placedBackend();
    const s = sessionByName(backend, "narval-training-sweep");
    // The takeover stops the other machine's copy; its exit carries the runtime's reason.
    await backend.request("sessions.continue", { id: s.id, takeover: true }, { host: s.host });
    await renderApp(`/session/${s.host}/${s.id}`, backend);
    await screen.findByRole("heading", { name: "narval-training-sweep" });
    expect(screen.getByTestId("exit-reason")).toHaveTextContent("Taken over by hetzner-ax41");

    // A session that ended with no runtime reason says nothing of the kind.
    cleanup();
    const plain = placedBackend();
    const p = sessionByName(plain, "narval-bench-notes");
    await renderApp(`/session/${p.host}/${p.id}`, plain);
    await screen.findByRole("heading", { name: "narval-bench-notes" });
    expect(screen.queryByTestId("exit-reason")).toBeNull();
  });

  it("unknown_pill_short", async () => {
    const backend = placedBackend();
    const u = sessionByName(backend, "shared-home-old-run");
    await renderApp("/inbox", backend);
    const pill = row(u.key).querySelector(".st") as HTMLElement;
    expect(pill.textContent).toBe("Unknown");
    // The detail is not lost: the pill's tooltip and the row's note keep it.
    expect(pill).toHaveAttribute("title", "From sharedvm02 sharing this home");
    expect(within(row(u.key)).getByTestId("placement-note")).toHaveTextContent("From sharedvm02 sharing this home");
    cleanup();
    await renderApp(`/session/${u.host}/${u.id}`, backend);
    await screen.findByRole("heading", { name: "shared-home-old-run" });
    expect(screen.getByTestId("composer-elsewhere")).toHaveTextContent("From sharedvm02 sharing this home — state unknown here");
    expect(document.querySelector(".sd-title .st")?.textContent).toBe("Unknown");
  });

  it("status_short_node_in_note", async () => {
    const backend = quietBackend({ specs: [...SPECS, ...PLACED_SPECS, ...UNKNOWN_SPECS] });
    await renderApp("/inbox", backend);
    for (const [name, pill, note] of [
      ["narval-training-sweep", "Running", "Runs on narval2 — read-only here"],
      ["narval-bench-notes", "Stopped", "Stopped on narval"],
      ["shared-home-unnamed", "Unknown", "From another machine sharing this home"],
    ] as const) {
      const r = row(sessionByName(backend, name).key);
      expect((r.querySelector(".st") as HTMLElement).textContent).toBe(pill);
      const n = within(r).getByTestId("placement-note");
      expect(n).toHaveTextContent(note);
      // The note truncates in its own box, with the full text on hover.
      expect(n).toHaveClass("ibx-note");
      expect(n.getAttribute("title")).toMatch(new RegExp(`^${note}`));
    }

    cleanup();
    const s = sessionByName(backend, "narval-training-sweep");
    await renderApp(`/session/${s.host}/${s.id}`, backend);
    await screen.findByRole("heading", { name: "narval-training-sweep" });
    expect(document.querySelector(".sd-title .st")?.textContent).toBe("Running");
    const sub = document.querySelector(".sd-meta [data-testid=placement-note]") as HTMLElement;
    expect(sub).toHaveTextContent("Runs on narval2 — read-only here");
    expect(sub).toHaveAttribute("title", "Runs on narval2 — read-only here");
  });

  it("switch_only_when_node_addressable", async () => {
    // narval2 is a node the hub reached (it has an address): its session offers the switch.
    const backend = placedBackend();
    const s = sessionByName(backend, "narval-training-sweep");
    await renderApp("/inbox", backend);
    expect(within(row(s.key)).getByRole("button", { name: "Switch to narval2" })).toBeInTheDocument();
    cleanup();

    // The same node with no address on record cannot be connected to: read-only, and Continue anyway is offered instead.
    const noAddr = placedBackend();
    const hz = FIXTURE_HOSTS.find((h) => h.entry.id === "hz")!.entry;
    const entry: HostEntry = { ...hz, nodes: (hz.nodes ?? []).map((n) => (n.key === "narval2" ? { ...n, address: null } : n)) };
    await noAddr.request("hosts.update", entry, {});
    await renderApp("/inbox", noAddr);
    const r = row(sessionByName(noAddr, "narval-training-sweep").key);
    expect(within(r).queryByRole("button", { name: /Switch to/ })).toBeNull();
    expect(within(r).getByTestId("node-unreachable")).toHaveTextContent("another machine sharing this home");
    expect(within(r).getByRole("button", { name: "Continue here anyway…" })).toBeInTheDocument();
    cleanup();

    // A node the host does not list at all is the same.
    const unlisted: Spec = { n: 68, name: "unlisted-node-worker", driver: "claude", host: "hz", proj: "marsad", branch: "main", agoMin: 1, cost: 0.1, kind: "working", line: "Working on narval9", placement: "elsewhere", node: { key: "narval9", hostname: "narval9" } };
    const other = quietBackend({ specs: [...SPECS, unlisted] });
    await renderApp("/inbox", other);
    const r2 = row(sessionByName(other, "unlisted-node-worker").key);
    expect(within(r2).queryByRole("button", { name: /Switch to/ })).toBeNull();
    expect(within(r2).getByTestId("node-unreachable")).toBeInTheDocument();
    expect(within(r2).getByRole("button", { name: "Continue here anyway…" })).toBeInTheDocument();
  });

  it("moved_stub_hidden_when_successor_listed", async () => {
    const backend = quietBackend({ specs: [...SPECS, ...PLACED_SPECS, ...MOVED_SPECS] });
    const listed = sessionByName(backend, "narval-moved-notes");
    const successor = sessionByName(backend, "narval-training-sweep-continued");
    const unlisted = sessionByName(backend, "narval-moved-unlisted");
    await renderApp("/inbox", backend);
    // The successor carries the conversation on, so its stub is not listed; a stub whose successor is not here stays.
    expect(row(successor.key)).not.toBeNull();
    expect(row(listed.key)).toBeNull();
    expect(within(row(unlisted.key)).getByTestId("placement-note")).toHaveTextContent("Continued on narval");
  });
});
