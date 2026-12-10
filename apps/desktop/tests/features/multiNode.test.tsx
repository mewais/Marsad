import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { PLACED_SPECS, UNKNOWN_SPECS } from "../../src/bridge/fixture/placed";
import { SPECS, type Spec } from "../../src/bridge/fixture/sessions";
import { placementNote, placementTitle, placementWords } from "../../src/state";
import { quietBackend, renderApp, sessionByName } from "../helpers";

/** The fixture with the two sessions that live on the host's other nodes. */
const placedBackend = () => quietBackend({ specs: [...SPECS, ...PLACED_SPECS] });
const row = (key: string) => document.querySelector(`[data-session="${key}"]`) as HTMLElement;

async function hostsPanel(backend = quietBackend(), host = "hz") {
  const r = await renderApp("/inbox", backend);
  act(() => r.history.push(`/hosts?h=${host}`));
  await screen.findByRole("listbox", { name: "Hosts" });
  return { ...r, panel: await screen.findByRole("complementary", { name: /details$/ }) };
}

afterEach(() => cleanup());

describe("multi-node hosts", () => {
  it("elsewhere_session_shows_running_on_node_and_read_only", async () => {
    const backend = placedBackend();
    const s = sessionByName(backend, "narval-training-sweep");
    await renderApp("/inbox", backend);
    const r = row(s.key);
    expect(within(r).getByTestId("placement-note")).toHaveTextContent("Runs on narval2 — read-only here");
    expect(within(r).getByRole("button", { name: "Switch to narval2" })).toBeInTheDocument();
    expect(r.textContent).not.toMatch(/lost|dead/i);

    cleanup();
    await renderApp(`/session/${s.host}/${s.id}`, backend);
    await screen.findByRole("heading", { name: "narval-training-sweep" });
    expect(screen.getAllByText("Runs on narval2 — read-only here").length).toBeGreaterThan(0);
    const box = screen.getByRole("textbox", { name: "Message" });
    expect(box).toBeDisabled();
    expect(box).toHaveAttribute("placeholder", "Runs on narval2 — switch node to control");
    const notice = screen.getByTestId("composer-elsewhere");
    expect(notice).toHaveTextContent("Runs on narval2 — switch node to control");
    expect(within(notice).getByRole("button", { name: "Switch to narval2" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Interrupt" })).toBeDisabled();
    // The transcript stays readable.
    expect(screen.getAllByText(/Running the learning-rate sweep on narval2|Starting on/).length).toBeGreaterThan(0);
  });

  it("stopped_elsewhere_offers_continue_here", async () => {
    const user = userEvent.setup();
    const backend = placedBackend();
    const s = sessionByName(backend, "narval-bench-notes");
    await renderApp("/inbox", backend);
    const r = row(s.key);
    expect(within(r).getByTestId("placement-note")).toHaveTextContent("Stopped on narval");
    expect(within(r).queryByRole("button", { name: "Switch to narval" })).toBeNull();
    expect(r.textContent).not.toMatch(/lost|dead/i);

    // The session page first: continuing it (below) starts it here, which changes what the page shows.
    cleanup();
    await renderApp(`/session/${s.host}/${s.id}`, backend);
    await screen.findByRole("heading", { name: "narval-bench-notes" });
    expect(screen.getByTestId("placement-note")).toHaveTextContent("Stopped on narval");
    expect(screen.getByRole("button", { name: "Continue here" })).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Message" })).toBeDisabled();
    expect(screen.getByTestId("composer-elsewhere")).toHaveTextContent("Stopped on narval. Continue it here to send messages.");
    expect(screen.getByText(/Finished on narval at 09:14/)).toBeInTheDocument();

    cleanup();
    await renderApp("/inbox", backend);
    await user.click(within(row(s.key)).getByRole("button", { name: "Continue here" }));
    await waitFor(() => expect(backend.requests.some((q) => q.method === "sessions.continue")).toBe(true));
    expect(backend.requests.find((q) => q.method === "sessions.continue")?.params).toMatchObject({ id: s.id });
  });

  it("unknown_elsewhere_wording", async () => {
    const backend = quietBackend({ specs: [...SPECS, ...UNKNOWN_SPECS] });
    const named = sessionByName(backend, "shared-home-old-run");
    const unnamed = sessionByName(backend, "shared-home-unnamed");
    await renderApp("/inbox", backend);
    for (const [s, words] of [[named, "From sharedvm02 sharing this home"], [unnamed, "From another machine sharing this home"]] as const) {
      const r = row(s.key);
      expect(within(r).getByTestId("placement-note")).toHaveTextContent(words);
      expect(r.textContent).not.toMatch(/lost/i);
      // Only the takeover (behind a confirmation) is offered: nothing says where it runs, so nothing to switch to.
      expect(within(r).queryByRole("button", { name: /Switch to|^Continue here$|Delete/ })).toBeNull();
    }

    cleanup();
    await renderApp(`/session/${named.host}/${named.id}`, backend);
    await screen.findByRole("heading", { name: "shared-home-old-run" });
    expect(screen.getByTestId("placement-note")).toHaveTextContent("From sharedvm02 sharing this home");
    const box = screen.getByRole("textbox", { name: "Message" });
    expect(box).toBeDisabled();
    expect(screen.getByTestId("composer-elsewhere")).toHaveTextContent("From sharedvm02 sharing this home — state unknown here");
    for (const name of [/Switch to/, /^Delete$/, /End session/, /Interrupt/, /^Continue( here)?$/]) expect(screen.queryByRole("button", { name })).toBeNull();
    expect(document.body.textContent).not.toMatch(/running on|lost/i);
    // The transcript stays readable.
    expect(screen.getAllByText(/Left over from sharedvm02|Starting on/).length).toBeGreaterThan(0);
  });

  it("host_chip_shows_pinned_node", async () => {
    const backend = placedBackend();
    await renderApp("/inbox", backend);
    const chipNode = screen.getAllByTestId("host-node")[0];
    expect(chipNode.closest(".host")?.textContent).toBe("hetzner-ax41 · narval2");
    // The hosts list says the same.
    cleanup();
    await hostsPanel(backend);
    const list = screen.getByRole("listbox", { name: "Hosts" });
    expect(within(list.querySelector('[data-host="hz"]') as HTMLElement).getByTestId("host-node")).toHaveTextContent("· narval2");
  });

  it("switch_node_calls_hosts_pin", async () => {
    const user = userEvent.setup();
    const { backend, panel } = await hostsPanel();
    await user.click(within(panel).getByRole("button", { name: "Switch node ▸" }));
    await user.click(await screen.findByRole("menuitem", { name: /^narval\b/ }));
    await waitFor(() => expect(backend.requests.filter((q) => q.method === "hosts.pin")).toHaveLength(1));
    expect(backend.requests.find((q) => q.method === "hosts.pin")?.params).toEqual({ id: "hz", node: "narval" });
  });

  it("connect_any_calls_hosts_pin_null", async () => {
    const user = userEvent.setup();
    const { backend, panel } = await hostsPanel();
    await user.click(within(panel).getByRole("button", { name: "Switch node ▸" }));
    await user.click(await screen.findByRole("menuitem", { name: /^Connect to any node/ }));
    await waitFor(() => expect(backend.requests.filter((q) => q.method === "hosts.pin")).toHaveLength(1));
    expect(backend.requests.find((q) => q.method === "hosts.pin")?.params).toEqual({ id: "hz", node: null });
  });

  it("pinned_unreachable_shows_connect_any", async () => {
    const user = userEvent.setup();
    const { backend, panel } = await hostsPanel();
    const reason = "narval2 (pinned node) isn't reachable: ssh: connect to host 10.1.0.2 port 22: No route to host";
    act(() => backend.setLink("hz", { state: "failed", problem: "unreachable", reason }));
    const card = await within(panel).findByTestId("pinned-unreachable");
    expect(card).toHaveTextContent(reason);
    expect(backend.requests.some((q) => q.method === "hosts.pin")).toBe(false);
    await user.click(within(card).getByRole("button", { name: "Connect to any node" }));
    await waitFor(() => expect(backend.requests.filter((q) => q.method === "hosts.pin")).toHaveLength(1));
    expect(backend.requests.find((q) => q.method === "hosts.pin")?.params).toEqual({ id: "hz", node: null });
  });

  it("placement_label_has_title_with_full_text", async () => {
    const backend = quietBackend({ specs: [...SPECS, ...PLACED_SPECS, ...UNKNOWN_SPECS] });
    const running = sessionByName(backend, "narval-training-sweep");
    const stopped = sessionByName(backend, "narval-bench-notes");
    const unknown = sessionByName(backend, "shared-home-old-run");

    await renderApp("/inbox", backend);
    for (const [s, short, full] of [
      [running, "Running", "Runs on narval2 — read-only here"],
      [stopped, "Stopped", "Stopped on narval"],
      [unknown, "Unknown", "From sharedvm02 sharing this home"],
    ] as const) {
      const pill = row(s.key).querySelector(".st") as HTMLElement;
      expect(pill).toHaveTextContent(short);
      expect(pill).toHaveAttribute("title", full);
    }

    cleanup();
    await renderApp(`/session/${unknown.host}/${unknown.id}`, backend);
    await screen.findByRole("heading", { name: "shared-home-old-run" });
    const headerPill = document.querySelector(".sd-title .st") as HTMLElement;
    expect(headerPill).toHaveTextContent("Unknown");
    expect(headerPill).toHaveAttribute("title", "From sharedvm02 sharing this home");
  });

  it("unknown_host_shows_another_machine_not_key", async () => {
    const rawKey = "79094bf5d0a1eba3";
    const rawSpec: Spec = {
      n: 67,
      name: "raw-key-remote-worker",
      driver: "claude",
      host: "hz",
      proj: "marsad",
      branch: "exp/raw-key",
      agoMin: 1,
      cost: 0.45,
      kind: "working",
      line: "Running remote job without hostname",
      placement: "elsewhere",
      node: { key: rawKey },
    };
    const backend = quietBackend({ specs: [...SPECS, rawSpec] });
    const s = sessionByName(backend, "raw-key-remote-worker");

    await renderApp("/inbox", backend);
    const inboxPill = row(s.key).querySelector(".st") as HTMLElement;
    expect(inboxPill).toHaveTextContent("Running");
    expect(within(row(s.key)).getByTestId("placement-note")).toHaveTextContent("Runs on another machine — read-only here");
    expect(row(s.key).textContent).not.toContain(rawKey);
    expect(inboxPill).toHaveAttribute("title", `Runs on another machine — read-only here (machine ${rawKey})`);

    cleanup();
    await renderApp(`/session/${s.host}/${s.id}`, backend);
    await screen.findByRole("heading", { name: "raw-key-remote-worker" });
    const headerPill = document.querySelector(".sd-title .st") as HTMLElement;
    expect(headerPill).toHaveTextContent("Running");
    expect(headerPill.textContent).not.toContain(rawKey);
    expect(headerPill).toHaveAttribute("title", `Runs on another machine — read-only here (machine ${rawKey})`);

    // Direct checks: with no hostname (the backend sends none) every placement kind says "another machine", and the key
    // appears in the tooltip only, as "(machine <key>)".
    expect(placementNote({ placement: "elsewhere", onNode: "", moved: null })).toBe("Runs on another machine — read-only here");
    expect(placementNote({ placement: "stopped_elsewhere", onNode: "", moved: null })).toBe("Stopped on another machine");
    expect(placementNote({ placement: "unknown_elsewhere", onNode: "", moved: null })).toBe("From another machine sharing this home");
    expect(placementNote({ placement: "local", onNode: "", moved: { key: rawKey, id: "s1", hostname: "" } })).toBe("Continued on another machine");
    // The pill is short and never names the machine.
    expect(placementWords({ placement: "unknown_elsewhere", moved: null })).toBe("Unknown");
    expect(placementWords({ placement: "local", moved: { key: rawKey, id: "s1", hostname: "" } })).toBe("Continued");
    expect(placementTitle({ placement: "elsewhere", onNode: "", onNodeKey: rawKey, moved: null })).toBe(`Runs on another machine — read-only here (machine ${rawKey})`);
    expect(placementTitle({ placement: "local", onNode: "", moved: { key: rawKey, id: "s1", hostname: "" } })).toBe(`Continued on another machine (machine ${rawKey})`);
    // A known hostname is shown as is, with no key in the tooltip.
    expect(placementTitle({ placement: "elsewhere", onNode: "narval3", onNodeKey: rawKey, moved: null })).toBe("Runs on narval3 — read-only here");
  });
});
