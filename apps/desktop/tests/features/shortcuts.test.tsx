import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { chordOf, installShortcuts, registerShortcut } from "../../src/shortcuts/registry";
import { mountApp, renderApp, sessionByName } from "../helpers";
import type { FixtureBackend } from "../../src/bridge/fixture/FixtureBackend";

const selected = () => document.querySelector('.ibx-item[aria-current="true"]')?.getAttribute("data-session");
const rowStatus = (key: string) => document.querySelector(`.ibx-item[data-session="${key}"]`)?.getAttribute("data-status");
const answers = (backend: FixtureBackend) => backend.requests.filter((r) => r.method === "session.command");

async function selectByName(user: ReturnType<typeof userEvent.setup>, backend: FixtureBackend, name: string) {
  const target = sessionByName(backend, name).key;
  for (let i = 0; i < 20 && selected() !== target; i++) await user.keyboard("{ArrowDown}");
  expect(selected()).toBe(target);
}

describe("chordOf: the chord a keyboard event makes", () => {
  it("names Ctrl, Alt and Shift chords the way the registry keys them", () => {
    expect(chordOf({ key: "n", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false })).toBe("mod+n");
    expect(chordOf({ key: "N", ctrlKey: true, metaKey: false, altKey: false, shiftKey: true })).toBe("mod+shift+n");
    expect(chordOf({ key: "/", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false })).toBe("mod+/");
    expect(chordOf({ key: "2", ctrlKey: false, metaKey: false, altKey: true, shiftKey: false })).toBe("alt+2");
    expect(chordOf({ key: "a", ctrlKey: false, metaKey: false, altKey: true, shiftKey: false })).toBe("alt+a");
    expect(chordOf({ key: "Enter", ctrlKey: false, metaKey: false, altKey: false, shiftKey: false })).toBe("enter");
  });

  it("reads an Alt chord from the physical key where the layout changes the character (macOS Option+1 is '¡')", () => {
    expect(chordOf({ key: "¡", code: "Digit1", ctrlKey: false, metaKey: false, altKey: true, shiftKey: false })).toBe("alt+1");
    expect(chordOf({ key: "å", code: "KeyA", ctrlKey: false, metaKey: false, altKey: true, shiftKey: false })).toBe("alt+a");
  });
});

describe("plain keys no longer act on the Inbox", () => {
  it("1, a and d do not answer the selected permission gate; Alt+A does", async () => {
    const user = userEvent.setup();
    const { backend } = await renderApp();
    await selectByName(user, backend, "pdf-renderer-worker");
    await user.keyboard("1");
    await user.keyboard("a");
    await user.keyboard("d");
    expect(answers(backend)).toHaveLength(0);
    await user.keyboard("{Alt>}a{/Alt}");
    await waitFor(() => expect(answers(backend)).toHaveLength(1));
    expect(answers(backend)[0].params).toMatchObject({ command: { command: "answer_gate", request_id: "p-pdf", decision: { choice: "allow" } } });
  });

  it("Alt+D denies the selected gate", async () => {
    const user = userEvent.setup();
    const { backend } = await renderApp();
    await selectByName(user, backend, "pdf-renderer-worker");
    await user.keyboard("{Alt>}d{/Alt}");
    await waitFor(() => expect(answers(backend)).toHaveLength(1));
    expect(answers(backend)[0].params).toMatchObject({ command: { decision: { choice: "deny" } } });
  });

  it("e does not mark a finished session seen; Ctrl+E does", async () => {
    const user = userEvent.setup();
    const { backend } = await renderApp();
    const target = sessionByName(backend, "ci-repro-windows").key;
    await selectByName(user, backend, "ci-repro-windows");
    expect(rowStatus(target)).toBe("done");
    await user.keyboard("e");
    expect(rowStatus(target)).toBe("done");
    await user.keyboard("{Control>}e{/Control}");
    await waitFor(() => expect(rowStatus(target)).toBe("idle"));
  });

  it("j and k do not move the selection; the arrow keys do", async () => {
    const user = userEvent.setup();
    await renderApp();
    const before = selected();
    await user.keyboard("j");
    await user.keyboard("k");
    expect(selected()).toBe(before);
    await user.keyboard("{ArrowDown}");
    expect(selected()).not.toBe(before);
  });

  it("/, ? and n open nothing", async () => {
    const user = userEvent.setup();
    await renderApp();
    await user.keyboard("/");
    expect(document.activeElement).not.toBe(screen.getByRole("searchbox", { name: "Filter sessions" }));
    await user.keyboard("?");
    expect(screen.queryByRole("dialog", { name: "Keyboard shortcuts" })).toBeNull();
    await user.keyboard("n");
    expect(screen.queryByRole("dialog", { name: "New session" })).toBeNull();
  });
});

describe("the new chords act", () => {
  it("Ctrl+1 … Ctrl+5 go to the sections; the g-then-letter sequences are gone", async () => {
    const user = userEvent.setup();
    const { history } = await renderApp("/inbox");
    await user.keyboard("{Control>}5{/Control}");
    await waitFor(() => expect(history.store.get()).toBe("/settings"));
    await user.keyboard("{Control>}3{/Control}");
    await waitFor(() => expect(history.store.get()).toBe("/hosts"));
    await user.keyboard("{Control>}4{/Control}");
    await waitFor(() => expect(history.store.get()).toBe("/config"));
    await user.keyboard("{Control>}2{/Control}");
    await waitFor(() => expect(history.store.get()).toBe("/workstreams"));
    await user.keyboard("{Control>}1{/Control}");
    await waitFor(() => expect(history.store.get()).toBe("/inbox"));
    await user.keyboard("g");
    await user.keyboard("w");
    expect(history.store.get()).toBe("/inbox");
  });

  it("Ctrl+N opens New session and Ctrl+Shift+N opens New workstream", async () => {
    const user = userEvent.setup();
    await renderApp("/inbox");
    await user.keyboard("{Control>}n{/Control}");
    expect(await screen.findByRole("dialog", { name: "New session" })).toBeInTheDocument();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "New session" })).toBeNull());
    await user.keyboard("{Control>}{Shift>}n{/Shift}{/Control}");
    expect(await screen.findByRole("dialog", { name: "New workstream" })).toBeInTheDocument();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "New workstream" })).toBeNull());
  });

  it("Ctrl+F on the Inbox focuses the filter, not the transcript's find bar", async () => {
    const user = userEvent.setup();
    await renderApp("/inbox");
    await user.keyboard("{Control>}f{/Control}");
    expect(document.activeElement).toBe(screen.getByRole("searchbox", { name: "Filter sessions" }));
  });

  it("Alt+R on a workstream with a waiting handoff opens its review; plain r does not", async () => {
    const user = userEvent.setup();
    await mountApp("/workstreams/ws-invoice");
    await screen.findByTestId("graph-canvas", {}, { timeout: 4000 });
    // With nothing selected the inspector already shows the waiting handoff; select a node first so the key is what opens it.
    await user.click(screen.getAllByText("csv-schema-worker")[0]);
    await waitFor(() => expect(screen.queryByTestId("edge-gate")).toBeNull());
    await user.keyboard("r");
    expect(screen.queryByTestId("edge-gate")).toBeNull();
    await user.keyboard("{Alt>}r{/Alt}");
    expect(await screen.findByTestId("edge-gate")).toBeInTheDocument();
  });

  it("Ctrl+0 fits the graph exactly as the Fit button does", async () => {
    const user = userEvent.setup();
    await mountApp("/workstreams/ws-invoice");
    await screen.findByTestId("graph-canvas", {}, { timeout: 4000 });
    const zoom = () => document.querySelector(".zoomv")!.textContent;
    await user.click(screen.getByRole("button", { name: "Zoom in" }));
    const zoomed = zoom();
    await user.keyboard("{Control>}0{/Control}");
    const byKey = zoom();
    expect(byKey).not.toBe(zoomed);
    await user.click(screen.getByRole("button", { name: "Zoom in" }));
    await user.click(screen.getByRole("button", { name: "Fit" }));
    expect(byKey).toBe(zoom());
  });

  it("Ctrl+Shift+A adds a host on the Hosts page", async () => {
    const user = userEvent.setup();
    await mountApp("/hosts");
    await user.keyboard("{Control>}{Shift>}a{/Shift}{/Control}");
    expect(await screen.findByRole("dialog", { name: "Add host" })).toBeInTheDocument();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Add host" })).toBeNull());
  });
});

describe("Enter in the 'Other' answer of a question gate", () => {
  it("sends the typed answer once; digits typed there are text, not a pick", async () => {
    const user = userEvent.setup();
    const { backend } = await renderApp();
    await selectByName(user, backend, "migrate-auth-middleware");
    const other = screen.getByLabelText("Other answer");
    await user.click(other);
    await user.type(other, "12");
    expect(answers(backend)).toHaveLength(0);
    expect(other).toHaveValue("12");
    await user.keyboard("{Enter}");
    await waitFor(() => expect(answers(backend)).toHaveLength(1));
    expect(JSON.stringify(answers(backend)[0].params)).toContain('"12"');
  });

  it("Enter with an empty 'Other' sends nothing", async () => {
    const user = userEvent.setup();
    const { backend } = await renderApp();
    await selectByName(user, backend, "migrate-auth-middleware");
    await user.click(screen.getByLabelText("Other answer"));
    await user.keyboard("{Enter}");
    expect(answers(backend)).toHaveLength(0);
  });
});

describe("keys typed in a terminal belong to the shell", () => {
  const undo: (() => void)[] = [];
  afterEach(() => {
    undo.splice(0).forEach((f) => f());
    document.body.innerHTML = "";
  });

  /** A terminal's input element (xterm.js types into a textarea inside the box), the registry listening, and shortcuts that record what fired. */
  function setup() {
    const box = document.createElement("div");
    box.className = "xterm-box";
    const input = document.createElement("textarea");
    box.append(input);
    const outside = document.createElement("button");
    document.body.append(box, outside);
    const fired: string[] = [];
    undo.push(installShortcuts(document));
    for (const keys of ["escape", "mod+n", "mod+e", "mod+k", "mod+f", "mod+1", "mod+5", "alt+1", "mod+shift+n"])
      undo.push(registerShortcut({ id: `t-${keys}`, keys: [keys], title: keys, group: "Test", allowInInput: true, run: () => fired.push(keys) }));
    const press = (target: HTMLElement, init: KeyboardEventInit) => {
      const e = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
      target.dispatchEvent(e);
      return e;
    };
    return { input, outside, fired, press };
  }

  it("Esc, Ctrl+N/E/K/F/1/5 and Alt+1 do not fire app shortcuts and are not prevented", () => {
    const { input, fired, press } = setup();
    const keys: KeyboardEventInit[] = [
      { key: "Escape" },
      { key: "n", ctrlKey: true },
      { key: "e", ctrlKey: true },
      { key: "k", ctrlKey: true },
      { key: "f", ctrlKey: true },
      { key: "1", ctrlKey: true },
      { key: "5", ctrlKey: true },
      { key: "1", code: "Digit1", altKey: true },
    ];
    for (const k of keys) expect(press(input, k).defaultPrevented).toBe(false);
    expect(fired).toEqual([]);
  });

  it("a Ctrl+Shift chord still reaches the app from a terminal; Ctrl+Shift+V stays the terminal's paste", () => {
    const { input, fired, press } = setup();
    undo.push(registerShortcut({ id: "t-v", keys: ["mod+shift+v"], title: "v", group: "Test", run: () => fired.push("mod+shift+v") }));
    expect(press(input, { key: "N", ctrlKey: true, shiftKey: true }).defaultPrevented).toBe(true);
    expect(press(input, { key: "V", ctrlKey: true, shiftKey: true }).defaultPrevented).toBe(false);
    expect(fired).toEqual(["mod+shift+n"]);
  });

  it("outside a terminal the same keys fire as before", () => {
    const { outside, fired, press } = setup();
    press(outside, { key: "n", ctrlKey: true });
    press(outside, { key: "1", code: "Digit1", altKey: true });
    press(outside, { key: "Escape" });
    expect(fired).toEqual(["mod+n", "alt+1", "escape"]);
  });
});
