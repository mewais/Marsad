import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FixtureBackend } from "../../src/bridge/fixture/FixtureBackend";
import { MAX_DIRECTORY_TERMINALS, MAX_SESSION_TERMINALS } from "../../src/bridge/fixture/pty";
import type { PtyEvent, PtyStarted } from "../../src/bridge/wire";
import { hold, quietBackend, renderApp, sessionByName } from "../helpers";

/** xterm.js stands in (it needs a real canvas): every terminal the tab creates is recorded, with what it was shown and whether it was disposed. */
const xt = vi.hoisted(() => {
  class FakeTerm {
    cols = 100;
    rows = 30;
    disposed = false;
    shown = "";
    focused = 0;
    helper: HTMLTextAreaElement;
    selection = "";
    pasted: string[] = [];
    keyHandler: ((e: KeyboardEvent) => boolean) | null = null;
    private titleHandlers = new Set<(t: string) => void>();
    private handlers = new Set<(d: string) => void>();
    attachCustomKeyEventHandler(h: (e: KeyboardEvent) => boolean) {
      this.keyHandler = h;
    }
    /** A key pressed in the terminal: what xterm.js does with it (sends it unless the custom handler says no). */
    press(init: KeyboardEventInit) {
      const e = new KeyboardEvent("keydown", { cancelable: true, ...init });
      if (!this.keyHandler || this.keyHandler(e)) this.type(init.key ?? "");
      return e;
    }
    hasSelection() {
      return this.selection !== "";
    }
    getSelection() {
      return this.selection;
    }
    paste(t: string) {
      this.pasted.push(t);
      this.type(t);
    }
    onTitleChange(cb: (t: string) => void) {
      this.titleHandlers.add(cb);
      return { dispose: () => void this.titleHandlers.delete(cb) };
    }
    setTitle(t: string) {
      this.titleHandlers.forEach((h) => h(t));
    }
    constructor(el: HTMLElement) {
      this.helper = document.createElement("textarea");
      el.append(this.helper);
    }
    write(b: Uint8Array) {
      this.shown += new TextDecoder().decode(b);
    }
    onData(cb: (d: string) => void) {
      this.handlers.add(cb);
      return { dispose: () => void this.handlers.delete(cb) };
    }
    /** What the user typing into the terminal gives xterm.js to send. */
    type(d: string) {
      this.handlers.forEach((h) => h(d));
    }
    focus() {
      this.focused++;
      this.helper.focus();
    }
    dispose() {
      this.disposed = true;
      this.helper.remove();
    }
  }
  return { terms: [] as FakeTerm[], FakeTerm };
});
vi.mock("../../src/features/session/tabs/xterm", () => ({
  createTerminal: (el: HTMLElement) => {
    const term = new xt.FakeTerm(el);
    xt.terms.push(term);
    return { term, fit: { fit: () => undefined }, search: { findNext: () => true, findPrevious: () => true, clearDecorations: () => undefined } };
  },
}));

beforeAll(() => {
  // jsdom has none; the tab only needs it not to throw.
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});
beforeEach(() => {
  xt.terms.length = 0;
});

/** The session page of a local, idle session (`x1`), on its Terminal tab. */
async function openTerminal(backend: FixtureBackend = quietBackend()) {
  const s = sessionByName(backend, "docs-search-index");
  const r = await renderApp(`/session/${s.host}/${s.id}`, backend);
  await screen.findByRole("heading", { name: "docs-search-index" });
  const user = userEvent.setup();
  return { ...r, s, user, term: () => openTab(user, "Terminal") };
}

const openTab = (user: ReturnType<typeof userEvent.setup>, name: string) => user.click(screen.getByRole("tab", { name }));
const requests = (b: FixtureBackend, method: string) => b.requests.filter((r) => r.method === method);
const ptySubs = (b: FixtureBackend) => b.subscriptions.filter((s) => s.topic.startsWith("pty.output:"));
const last = () => xt.terms[xt.terms.length - 1];
/** The line above the terminal: what the tab knows, in words. */
const status = () => document.querySelector(".term-status") as HTMLElement;
/** `t` may still be undefined when the pane has not drawn yet: then the newest terminal, once there is one. */
const prompted = (t: { shown: string } | undefined) => waitFor(() => expect((t ?? last())?.shown).toContain("$ "));
const typed = async (t: { type: (d: string) => void; shown: string }, line: string, expectShown: string) => {
  act(() => t.type(`${line}\r`));
  await waitFor(() => expect(t.shown).toContain(expectShown));
};

describe("Terminal tab: attach to the session's terminal, never start another", () => {
  it("shows what is pending, then the shell; the first visit starts one shell and tells the host the size once attached", async () => {
    const backend = quietBackend();
    const { s, term } = await openTerminal(backend);
    const h = hold(backend, "pty.list");
    await term();
    expect(status()).toHaveTextContent("Looking for this session's terminal on the host…");
    expect(requests(backend, "pty.start")).toHaveLength(0); // nothing is started before the host has said there is none
    const g = hold(backend, "pty.start");
    h.release();
    await waitFor(() => expect(status()).toHaveTextContent("Starting a shell on the host…"));
    g.release();
    await waitFor(() => expect(status()).toHaveTextContent(s.snap.cwd!));
    expect(screen.getByRole("button", { name: "Close terminal" })).toBeEnabled();
    expect(requests(backend, "pty.start")).toHaveLength(1);
    expect(requests(backend, "pty.start")[0].params).toMatchObject({ target: { session: s.id } });
    await prompted(last());
    expect(requests(backend, "pty.resize").map((r) => r.params)).toEqual([{ id: backend.ptys.list(s.host)[0].id, cols: 100, rows: 30 }]);
    // And it is the user's shell: what is typed reaches it, in order, and its output comes back.
    await typed(last(), "echo hello-42", "hello-42");
    expect(backend.ptys.inputOf(s.host, s.id).join("")).toBe("echo hello-42\r");
    expect(last().focused).toBeGreaterThan(0);
  });

  it("coming back to the tab attaches to the same terminal with its scrollback: no second shell, and what ran meanwhile is there", async () => {
    const backend = quietBackend();
    const { s, term, user } = await openTerminal(backend);
    await term();
    await prompted(last());
    await typed(last(), "echo first-visit", "first-visit");
    const id = backend.ptys.list(s.host)[0].id;
    await openTab(user, "Activity");
    expect(last().disposed).toBe(true);
    // The shell goes on while the tab is away.
    await act(async () => void (await backend.request("pty.input", { id, data: "echo while-away\r" }, { host: s.host })));
    await term();
    await waitFor(() => expect(last().shown).toContain("while-away"));
    expect(last().shown).toContain("first-visit");
    expect(requests(backend, "pty.start")).toHaveLength(1);
    expect(backend.ptys.list(s.host).map((p) => p.id)).toEqual([id]);
    // It is live again, and typing works: the same shell answers.
    await typed(last(), "pwd", s.snap.cwd!);
  });

  it("opening and leaving the tab many times starts one shell and leaves no subscription and no xterm behind", async () => {
    const backend = quietBackend();
    const { s, term, user } = await openTerminal(backend);
    const N = 6;
    for (let i = 0; i < N; i++) {
      await term();
      await waitFor(() => expect(ptySubs(backend)).toHaveLength(1));
      await prompted(last());
      expect(xt.terms.filter((t) => !t.disposed)).toHaveLength(1);
      await openTab(user, "Activity");
      expect(ptySubs(backend)).toHaveLength(0);
      expect(backend.ptys.subscribers).toBe(0);
      expect(xt.terms.every((t) => t.disposed)).toBe(true);
    }
    expect(xt.terms).toHaveLength(N);
    expect(requests(backend, "pty.start")).toHaveLength(1);
    expect(requests(backend, "pty.list")).toHaveLength(N);
    expect(requests(backend, "pty.close")).toHaveLength(0); // leaving only detaches
    expect(backend.ptys.list(s.host)).toHaveLength(1);
  });

  it("leaving the tab while the shell is being started does not close it: it is the session's terminal, and the next visit attaches", async () => {
    const backend = quietBackend();
    const { s, term, user } = await openTerminal(backend);
    const g = hold(backend, "pty.start");
    await term();
    await waitFor(() => expect(g.pending()).toBe(1));
    await openTab(user, "Activity");
    g.release();
    await waitFor(() => expect(backend.ptys.list(s.host)).toHaveLength(1));
    expect(xt.terms).toHaveLength(0); // nothing was drawn for a tab that is gone
    await term();
    await prompted(last());
    expect(requests(backend, "pty.start")).toHaveLength(1);
    expect(requests(backend, "pty.close")).toHaveLength(0);
  });

  it("the session ending leaves its terminal alone", async () => {
    const backend = quietBackend();
    const { s, term, user } = await openTerminal(backend);
    await term();
    await prompted(last());
    await user.click(screen.getByRole("button", { name: "End session" }));
    await screen.findByRole("button", { name: "Continue" });
    expect(requests(backend, "pty.close")).toHaveLength(0);
    expect(backend.ptys.list(s.host)[0].exited).toBe(false);
    await typed(last(), "echo still-mine", "still-mine");
  });
});

describe("Terminal tab: the shell exits, and the terminal is closed", () => {
  it("the shell exiting says so with its status, keeps the output, sends nothing more, and offers a new terminal", async () => {
    const backend = quietBackend();
    const { s, term } = await openTerminal(backend);
    await term();
    await prompted(last());
    act(() => last().type("exit 3\r"));
    await waitFor(() => expect(status()).toHaveTextContent("The shell exited with status 3."));
    expect(last().shown).toContain("exit 3");
    expect(screen.queryByRole("button", { name: "Close terminal" })).toBeNull();
    act(() => last().type("x")); // not confirmed live any more: it goes nowhere
    expect(requests(backend, "pty.input").map((r) => (r.params as { data: string }).data)).not.toContain("x");
    expect(backend.ptys.list(s.host)[0]).toMatchObject({ exited: true, exit_code: 3 });
  });

  it("revisiting an exited terminal shows its exit and output without starting a shell; its tab is muted as exited, and closing it asks nothing", async () => {
    const user = userEvent.setup();
    const backend = quietBackend();
    const { s, term } = await openTerminal(backend);
    await term();
    await prompted(last());
    act(() => last().type("echo bye-1\rexit 7\r"));
    await waitFor(() => expect(status()).toHaveTextContent("exited with status 7"));
    const old = backend.ptys.list(s.host)[0].id;
    await openTab(user, "Activity");
    await term();
    await waitFor(() => expect(status()).toHaveTextContent("The shell exited with status 7."));
    expect(last().shown).toContain("bye-1");
    expect(requests(backend, "pty.start")).toHaveLength(1);
    expect(ptySubs(backend)).toHaveLength(0); // its stream ended with the exit
    expect(screen.getByRole("tab", { name: "Terminal 1 (exited)" })).toBeInTheDocument();
    const first = last();
    await user.click(screen.getByRole("button", { name: "Close tab" }));
    expect(await screen.findByText("No terminal is open")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(first.disposed).toBe(true);
    await user.click(screen.getByRole("button", { name: "Open a new terminal" }));
    await waitFor(() => expect(status()).toHaveTextContent(s.snap.cwd!));
    expect(requests(backend, "pty.start")).toHaveLength(2);
    const now = backend.ptys.list(s.host);
    expect(now).toHaveLength(1);
    expect(now[0].id).not.toBe(old);
    await typed(last(), "echo again", "again");
  });

  it("Close terminal asks first; cancelling closes nothing; confirming shows the pending state, then 'No terminal is open'", async () => {
    const backend = quietBackend();
    const { s, term, user } = await openTerminal(backend);
    await term();
    await prompted(last());
    await user.click(screen.getByRole("button", { name: "Close terminal" }));
    const dialog = await screen.findByRole("dialog", { name: "Close this terminal?" });
    expect(dialog).toHaveTextContent("The shell and anything running in it will be ended.");
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(requests(backend, "pty.close")).toHaveLength(0);
    expect(backend.ptys.list(s.host)[0].exited).toBe(false);

    const h = hold(backend, "pty.close");
    await user.click(screen.getByRole("button", { name: "Close terminal" }));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Close terminal" }));
    await waitFor(() => expect(status()).toHaveTextContent("Closing the terminal…"));
    expect(screen.getByRole("button", { name: "Close terminal" })).toHaveAttribute("aria-busy", "true");
    act(() => last().type("x")); // the host has not answered: nothing more goes to the shell
    expect(requests(backend, "pty.input").map((r) => (r.params as { data: string }).data)).not.toContain("x");
    h.release();
    expect(await screen.findByText("No terminal is open")).toBeInTheDocument();
    expect(requests(backend, "pty.close")).toHaveLength(1);
    expect(last().disposed).toBe(true);
    expect(ptySubs(backend)).toHaveLength(0);
    expect(backend.ptys.list(s.host)).toHaveLength(0);

    await user.click(screen.getByRole("button", { name: "Open a new terminal" }));
    await waitFor(() => expect(status()).toHaveTextContent(s.snap.cwd!));
    expect(requests(backend, "pty.start")).toHaveLength(2);
    await prompted(last());
  });

  it("a terminal closed from elsewhere is reported as lost, and Reattach asks the host what is left", async () => {
    const backend = quietBackend();
    const { s, term, user } = await openTerminal(backend);
    await term();
    await prompted(last());
    const id = backend.ptys.list(s.host)[0].id;
    // The host ends the output stream without the shell having exited on its own (here: the daemon dropped it).
    act(() => backend.endSubscriptions(`pty.output:${id}`, { code: "lagged", message: "the stream was dropped" }));
    await waitFor(() => expect(status()).toHaveTextContent("Lost the terminal: the stream was dropped"));
    await user.click(screen.getByRole("button", { name: "Reattach" }));
    await waitFor(() => expect(status()).toHaveTextContent(s.snap.cwd!));
    expect(requests(backend, "pty.start")).toHaveLength(1);
    expect(ptySubs(backend)).toHaveLength(1);
  });
});

describe("Terminal tab: failures say why", () => {
  it("the host cannot be asked: the reason, and Try again attaches once it can", async () => {
    const backend = quietBackend();
    const { s, term, user } = await openTerminal(backend);
    const h = hold(backend, "pty.list");
    h.failAll({ code: "upstream", message: "thinkpad-x1 is not connected" });
    await term();
    expect(await screen.findByText("Terminal not available")).toBeInTheDocument();
    expect(screen.getByText(/thinkpad-x1 is not connected/)).toBeInTheDocument();
    expect(requests(backend, "pty.start")).toHaveLength(0);
    h.healAll();
    await user.click(screen.getByRole("button", { name: "Try again" }));
    h.release();
    await waitFor(() => expect(status()).toHaveTextContent(s.snap.cwd!));
  });

  it("the host refuses to start a shell: the reason, and nothing is attached", async () => {
    const backend = quietBackend();
    const { term } = await openTerminal(backend);
    hold(backend, "pty.start").failAll({ code: "io", message: "io error: spawn /bin/zsh: No such file or directory", data: { marsad_error: "io", message: "spawn /bin/zsh: No such file or directory" } });
    await term();
    expect(await screen.findByText("Terminal not available")).toBeInTheDocument();
    expect(screen.getByText(/spawn \/bin\/zsh/)).toBeInTheDocument();
    expect(xt.terms).toHaveLength(0);
    expect(ptySubs(backend)).toHaveLength(0);
  });

  it("a close the host refuses is reported, and the tab asks the host what became of the terminal", async () => {
    const backend = quietBackend();
    const { s, term, user } = await openTerminal(backend);
    await term();
    await prompted(last());
    hold(backend, "pty.close").failAll({ code: "timeout", message: "timed out: terminal did not end" });
    await user.click(screen.getByRole("button", { name: "Close terminal" }));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Close terminal" }));
    expect(await screen.findByText("Could not close the terminal")).toBeInTheDocument();
    // The terminal is still there, and the tab says so from the host's answer, not its own guess.
    await waitFor(() => expect(status()).toHaveTextContent(s.snap.cwd!));
    expect(screen.queryByText("No terminal is open")).toBeNull();
    expect(backend.ptys.list(s.host)).toHaveLength(1);
    expect(requests(backend, "pty.start")).toHaveLength(1);
    await typed(last(), "echo alive", "alive");
  });

  it("an unreachable host: the reason is shown, typing is off and nothing is sent, and it works again when the host is back", async () => {
    const backend = quietBackend();
    const { s, term } = await openTerminal(backend);
    await term();
    await prompted(last());
    const t = last();
    // The local daemon's own link going away is the one every host request depends on.
    act(() => backend.setHubLink({ state: "reconnecting", error: "the daemon went away" }));
    await waitFor(() => expect(status()).toHaveTextContent("Typing is off"));
    expect(screen.getByRole("button", { name: "Close terminal" })).toBeDisabled();
    const sent = requests(backend, "pty.input").length;
    act(() => t.type("echo nope\r"));
    expect(requests(backend, "pty.input")).toHaveLength(sent);
    act(() => backend.setHubLink({ state: "connected" }));
    await waitFor(() => expect(status()).toHaveTextContent(s.snap.cwd!));
    await typed(t, "echo back", "back");
  });
});

describe("Terminal tab: Esc belongs to the shell", () => {
  it("Esc typed in the terminal reaches the shell; the page does not leave, blur or interrupt", async () => {
    const backend = quietBackend();
    const { s, term, user, history } = await openTerminal(backend);
    await term();
    await prompted(last());
    await waitFor(() => expect(document.activeElement).toBe(last().helper));
    const path = history.store.get();
    await user.keyboard("{Escape}");
    // xterm.js turns the key into the byte the shell reads.
    act(() => last().type("\x1b"));
    expect(history.store.get()).toBe(path);
    expect(document.activeElement).toBe(last().helper);
    expect(requests(backend, "session.command")).toHaveLength(0);
    await waitFor(() => expect(backend.ptys.inputOf(s.host).join("")).toContain("\x1b"));
  });

  it("the Close terminal dialog still closes on Esc, and the terminal is untouched", async () => {
    const backend = quietBackend();
    const { s, term, user } = await openTerminal(backend);
    await term();
    await prompted(last());
    await user.click(screen.getByRole("button", { name: "Close terminal" }));
    await screen.findByRole("dialog", { name: "Close this terminal?" });
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(requests(backend, "pty.close")).toHaveLength(0);
    expect(backend.ptys.list(s.host)[0].exited).toBe(false);
  });
});

describe("Terminal tab: keys and the clipboard", () => {
  const clip = { writeText: vi.fn(async (_t: string) => undefined), readText: vi.fn(async () => "pasted-text") };
  /** After `userEvent.setup()`, which installs its own clipboard. */
  const stubClipboard = () => {
    clip.writeText.mockClear();
    clip.readText.mockReset().mockResolvedValue("pasted-text");
    Object.defineProperty(navigator, "clipboard", { value: clip, configurable: true });
  };
  const inputs = (b: FixtureBackend) => requests(b, "pty.input").map((r) => (r.params as { data: string }).data).join("");

  it("Ctrl+Shift+C copies the selection and sends nothing to the shell; every Ctrl+Shift chord is kept from xterm.js", async () => {
    const backend = quietBackend();
    const { term } = await openTerminal(backend);
    await term();
    await prompted(last());
    stubClipboard();
    last().selection = "copied-line";
    let e!: KeyboardEvent;
    act(() => void (e = last().press({ key: "C", ctrlKey: true, shiftKey: true })));
    expect(e.defaultPrevented).toBe(true);
    await waitFor(() => expect(clip.writeText).toHaveBeenCalledWith("copied-line"));
    act(() => void last().press({ key: "X", ctrlKey: true, shiftKey: true }));
    // Ctrl+Shift+V: not prevented, so the browser's paste event reaches xterm.js; not sent as a key either.
    act(() => void (e = last().press({ key: "V", ctrlKey: true, shiftKey: true })));
    expect(e.defaultPrevented).toBe(false);
    await new Promise((r) => setTimeout(r, 20));
    expect(inputs(backend)).toBe("");
  });

  it("right-click copies when there is a selection, else pastes; a clipboard that cannot be read is said", async () => {
    const backend = quietBackend();
    const { term } = await openTerminal(backend);
    await term();
    await prompted(last());
    stubClipboard();
    const box = document.querySelector(".xterm-box") as HTMLElement;
    last().selection = "sel";
    act(() => void box.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
    await waitFor(() => expect(clip.writeText).toHaveBeenCalledWith("sel"));
    expect(clip.readText).not.toHaveBeenCalled();
    last().selection = "";
    act(() => void box.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
    await waitFor(() => expect(last().pasted).toEqual(["pasted-text"]));
    await waitFor(() => expect(inputs(backend)).toContain("pasted-text"));
    clip.readText.mockRejectedValue(new Error("permission denied"));
    act(() => void box.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
    expect(await screen.findByText("Could not read the clipboard: permission denied")).toHaveAttribute("role", "alert");
  });

  it("Ctrl+Shift+F opens the find bar; Esc closes it without leaving the page", async () => {
    const backend = quietBackend();
    const { term } = await openTerminal(backend);
    await term();
    await prompted(last());
    act(() => void last().press({ key: "F", ctrlKey: true, shiftKey: true }));
    const find = await screen.findByRole("textbox", { name: "Find in terminal" });
    await waitFor(() => expect(find).toHaveFocus());
    const user = userEvent.setup();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "Find in terminal" })).toBeNull());
    expect(screen.getByRole("heading", { name: "docs-search-index" })).toBeInTheDocument();
  });
});

describe("Terminal tab: one tab per terminal of the session", () => {
  const termTabs = () => within(screen.getByRole("tablist", { name: "Terminals" })).getAllByRole("tab").map((t) => t.textContent);
  const live = () => xt.terms.filter((t) => !t.disposed);

  it("lists, adds, switches and closes tabs with exactly one attached terminal and one subscription", async () => {
    const backend = quietBackend();
    const { s, term, user } = await openTerminal(backend);
    await term();
    await prompted(last());
    expect(termTabs()).toEqual(["Terminal 1"]);
    await user.click(screen.getByRole("button", { name: "New terminal" }));
    await waitFor(() => expect(termTabs()).toEqual(["Terminal 1", "Terminal 2"]));
    expect(requests(backend, "pty.start").map((r) => (r.params as { new: boolean }).new)).toEqual([false, true]);
    expect(screen.getByRole("tab", { name: "Terminal 2" })).toHaveAttribute("aria-selected", "true");
    await prompted(last());
    expect(live()).toHaveLength(1);
    expect(ptySubs(backend)).toHaveLength(1);
    const [one, two] = backend.ptys.list(s.host);
    await typed(last(), "echo in-two", "in-two");

    // Switching reattaches with the host's replay.
    await user.click(screen.getByRole("tab", { name: "Terminal 1" }));
    await waitFor(() => expect(ptySubs(backend).map((x) => x.topic)).toEqual([`pty.output:${one.id}`]));
    await prompted(last());
    expect(live()).toHaveLength(1);
    expect(backend.ptys.subscribers).toBe(1);
    // Ctrl+Shift+Right in the terminal: the next tab, its scrollback replayed.
    act(() => void last().press({ key: "ArrowRight", ctrlKey: true, shiftKey: true }));
    await waitFor(() => expect(ptySubs(backend).map((x) => x.topic)).toEqual([`pty.output:${two.id}`]));
    await waitFor(() => expect(last().shown).toContain("in-two"));
    expect(live()).toHaveLength(1);

    // The shell's title names its tab.
    act(() => last().setTitle("vim notes.md"));
    await waitFor(() => expect(termTabs()).toEqual(["Terminal 1", "vim notes.md"]));

    // × asks first for a live shell, then closes it; the neighbour becomes active.
    await user.click(screen.getByRole("button", { name: "Close vim notes.md" }));
    await user.click(within(await screen.findByRole("dialog", { name: "Close this terminal?" })).getByRole("button", { name: "Close terminal" }));
    await waitFor(() => expect(termTabs()).toEqual(["Terminal 1"]));
    expect(requests(backend, "pty.close").map((r) => r.params)).toEqual([{ id: two.id }]);
    await waitFor(() => expect(ptySubs(backend).map((x) => x.topic)).toEqual([`pty.output:${one.id}`]));
    expect(backend.ptys.subscribers).toBe(1);
    expect(live()).toHaveLength(1);
  });

  it("Ctrl+Shift+T opens a tab and Ctrl+Shift+W closes one, nothing reaching the shell", async () => {
    const backend = quietBackend();
    const { term } = await openTerminal(backend);
    await term();
    await prompted(last());
    act(() => void last().press({ key: "T", ctrlKey: true, shiftKey: true }));
    await waitFor(() => expect(termTabs()).toEqual(["Terminal 1", "Terminal 2"]));
    await prompted(last());
    act(() => void last().press({ key: "W", ctrlKey: true, shiftKey: true }));
    expect(await screen.findByRole("dialog", { name: "Close this terminal?" })).toBeInTheDocument();
    expect(requests(backend, "pty.input")).toHaveLength(0);
  });

  it("an exited terminal stays as a muted tab until closed", async () => {
    const backend = quietBackend();
    const { term, user } = await openTerminal(backend);
    await term();
    await prompted(last());
    await user.click(screen.getByRole("button", { name: "New terminal" }));
    await waitFor(() => expect(termTabs()).toHaveLength(2));
    await prompted(last());
    act(() => last().type("exit 2\r"));
    await waitFor(() => expect(termTabs()).toEqual(["Terminal 1", "Terminal 2 (exited)"]));
    expect(screen.getByText("Terminal 2 (exited)")).toHaveClass("faint");
    await user.click(screen.getByRole("button", { name: "Close Terminal 2" }));
    await waitFor(() => expect(termTabs()).toEqual(["Terminal 1"]));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("the host's limit is said inline, and nothing else changes", async () => {
    const backend = quietBackend();
    const { s, term, user } = await openTerminal(backend);
    await term();
    await prompted(last());
    for (let i = 1; i < MAX_SESSION_TERMINALS; i++)
      await act(async () => void (await backend.request("pty.start", { target: { session: s.id }, cols: 80, rows: 24, new: true }, { host: s.host })));
    await user.click(screen.getByRole("button", { name: "New terminal" }));
    expect(await screen.findByText(`This session already has ${MAX_SESSION_TERMINALS} terminals: close one to open another.`)).toHaveAttribute("role", "alert");
    expect(termTabs()).toHaveLength(MAX_SESSION_TERMINALS);
    expect(backend.ptys.list(s.host)).toHaveLength(MAX_SESSION_TERMINALS);
    expect(ptySubs(backend)).toHaveLength(1);
  });
});

/** The fixture's terminals follow the host's contract (marsad-agent `host/pty.rs`). */
describe("fixture terminals follow the host's contract", () => {
  const start = (b: FixtureBackend, host: string, target: { session?: string; cwd?: string }, fresh = false) =>
    b.request<PtyStarted>("pty.start", { target, cols: 80, rows: 24, new: fresh }, { host });
  const subscribe = (b: FixtureBackend, host: string, id: string, from?: number) => {
    const events: PtyEvent[] = [];
    const ends: unknown[] = [];
    const off = b.subscribe(`pty.output:${id}`, { host, from }, (e) => events.push(e as PtyEvent), (e) => ends.push(e));
    return { events, ends, off };
  };
  const tail = <T,>(a: T[]) => a[a.length - 1];
  /** The code of the error a request was refused with. */
  const codeOf = async (p: Promise<unknown>) => ((await p.catch((e) => e)) as { code: string }).code;
  const text = (events: PtyEvent[]) => events.map((e) => (e.kind === "output" ? atob(e.data) : "")).join("");

  it("start is idempotent per session: the live terminal is returned and says it was not created", async () => {
    const b = quietBackend();
    const s = sessionByName(b, "docs-search-index");
    const a = await start(b, s.host, { session: s.id });
    const again = await start(b, s.host, { session: s.id });
    expect([a.created, again.created]).toEqual([true, false]);
    expect(again.pty.id).toBe(a.pty.id);
    expect(((await b.request("pty.list", undefined, { host: s.host })) as { ptys: unknown[] }).ptys).toHaveLength(1);
    expect(await codeOf(start(b, s.host, { session: "nope" }))).toBe("not_found");
  });

  it("output replays from an offset, byte-exact, then follows live", async () => {
    const b = quietBackend();
    const s = sessionByName(b, "docs-search-index");
    const { pty } = await start(b, s.host, { session: s.id });
    await b.request("pty.input", { id: pty.id, data: "echo one\r" }, { host: s.host });
    const whole = subscribe(b, s.host, pty.id);
    await waitFor(() => expect(whole.events).toHaveLength(1));
    const all = text(whole.events);
    expect(whole.events[0]).toMatchObject({ kind: "output", offset: 0 });
    const cut = 12;
    const part = subscribe(b, s.host, pty.id, cut);
    await waitFor(() => expect(part.events).toHaveLength(1));
    expect(part.events[0]).toMatchObject({ kind: "output", offset: cut });
    expect(text(part.events)).toBe(all.slice(cut));
    await b.request("pty.input", { id: pty.id, data: "echo two\r" }, { host: s.host });
    await waitFor(() => expect(text(part.events)).toContain("two"));
    // Offsets are contiguous across the replay and the live output.
    let at = cut;
    for (const e of part.events) {
      if (e.kind !== "output") continue;
      expect(e.offset).toBe(at);
      at += atob(e.data).length;
    }
    whole.off();
    part.off();
  });

  it("an exit ends the stream with `exited`, replayable for a later subscriber; a new open starts beside it, closing removes it", async () => {
    const b = quietBackend();
    const s = sessionByName(b, "docs-search-index");
    const { pty } = await start(b, s.host, { session: s.id });
    const first = subscribe(b, s.host, pty.id);
    await b.request("pty.input", { id: pty.id, data: "exit 4\r" }, { host: s.host });
    await waitFor(() => expect(first.ends).toEqual([null]));
    expect(tail(first.events)).toEqual({ kind: "exited", code: 4 });
    expect(b.subscriptions.filter((x) => x.topic.startsWith("pty.output:"))).toHaveLength(0);
    // A late subscriber: the scrollback, then the exit, then the end.
    const late = subscribe(b, s.host, pty.id);
    await waitFor(() => expect(late.ends).toEqual([null]));
    expect(late.events[0]).toMatchObject({ kind: "output", offset: 0 });
    expect(tail(late.events)).toEqual({ kind: "exited", code: 4 });
    // One that had it all (the exit included) has nothing left; one from nowhere is refused.
    const total = atob((late.events[0] as { data: string }).data).length;
    expect(total).toBeGreaterThan(0);
    const done = subscribe(b, s.host, pty.id, total + 1);
    const bogus = subscribe(b, s.host, pty.id, total + 2);
    await waitFor(() => expect(done.ends).toEqual([null]));
    expect(done.events).toEqual([]);
    await waitFor(() => expect(bogus.ends).toHaveLength(1));
    expect((bogus.ends[0] as { code: string }).code).toBe("invalid_params");
    // Input to it is refused; the next open starts a live one beside it, and the exited one stays listed until closed.
    expect(await codeOf(b.request("pty.input", { id: pty.id, data: "x" }, { host: s.host }))).toBe("invalid_params");
    const fresh = await start(b, s.host, { session: s.id });
    expect(fresh.created).toBe(true);
    expect(fresh.pty.id).not.toBe(pty.id);
    expect(((await b.request("pty.list", undefined, { host: s.host })) as { ptys: unknown[] }).ptys).toHaveLength(2);
    await b.request("pty.close", { id: pty.id }, { host: s.host });
    expect(((await b.request("pty.list", undefined, { host: s.host })) as { ptys: unknown[] }).ptys).toHaveLength(1);
    // Closing ends it: its subscribers see `exited`.
    const live = subscribe(b, s.host, fresh.pty.id);
    await waitFor(() => expect(live.events).toHaveLength(1));
    await b.request("pty.close", { id: fresh.pty.id }, { host: s.host });
    await waitFor(() => expect(live.ends).toEqual([null]));
    expect(tail(live.events)).toMatchObject({ kind: "exited" });
    expect(((await b.request("pty.list", undefined, { host: s.host })) as { ptys: unknown[] }).ptys).toHaveLength(0);
  });

  it("deleting the session closes its terminal (ending the session does not); directory terminals are capped", async () => {
    const b = quietBackend();
    const s = sessionByName(b, "docs-search-index");
    const { pty } = await start(b, s.host, { session: s.id });
    const watch = subscribe(b, s.host, pty.id);
    await waitFor(() => expect(watch.events).toHaveLength(1));
    await b.request("sessions.stop", { id: s.id }, { host: s.host });
    expect(b.ptys.list(s.host)).toHaveLength(1);
    await b.request("sessions.delete", { id: s.id }, { host: s.host });
    await waitFor(() => expect(watch.ends).toEqual([null]));
    expect(tail(watch.events)).toMatchObject({ kind: "exited" });
    expect(b.ptys.list(s.host)).toHaveLength(0);
    for (let i = 0; i < MAX_DIRECTORY_TERMINALS; i++) expect((await start(b, s.host, { cwd: "/tmp" })).created).toBe(true);
    expect(await codeOf(start(b, s.host, { cwd: "/tmp" }))).toBe("limit_reached");
  });
});
