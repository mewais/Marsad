import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FixtureBackend } from "../../src/bridge/fixture/FixtureBackend";
import { rememberTab } from "../../src/features/session/tabMemory";
import { sessionPath } from "../../src/router";
import { quietBackend, renderApp, sessionByName } from "../helpers";

// upgrade-tauri-2-5 and docs-search-index are two idle local sessions of the fixture.
const A = "upgrade-tauri-2-5";
const B = "docs-search-index";

/** xterm.js stands in (it needs a real canvas): every terminal the tab creates is recorded, with what it was shown. */
const xt = vi.hoisted(() => {
  class FakeTerm {
    cols = 100;
    rows = 30;
    disposed = false;
    shown = "";
    helper: HTMLTextAreaElement;
    private handlers = new Set<(d: string) => void>();
    attachCustomKeyEventHandler() {}
    hasSelection() {
      return false;
    }
    getSelection() {
      return "";
    }
    onTitleChange() {
      return { dispose: () => undefined };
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
    type(d: string) {
      this.handlers.forEach((h) => h(d));
    }
    focus() {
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
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

beforeEach(() => {
  xt.terms.length = 0;
});

const requests = (b: FixtureBackend, method: string) => b.requests.filter((r) => r.method === method);
const selected = (name: string) => screen.getByRole("tab", { name }).getAttribute("aria-selected");
/** The newest terminal the Terminal tab drew, once it has drawn one. */
const lastTerm = () => xt.terms[xt.terms.length - 1];

/** Mount the app on `name`'s session at `path` (default: the session's own address, no section). */
async function openSession(name: string, backend: FixtureBackend, path?: string) {
  const s = sessionByName(backend, name);
  const mounted = await renderApp(path ?? `/session/${s.host}/${s.id}`, backend);
  await screen.findByRole("heading", { name });
  return { ...mounted, s, key: `${s.host}/${s.id}`, user: userEvent.setup() };
}

/** Leave the page for another session's address, as an Inbox click or the palette does (no section named). */
const goTo = (history: { push(p: string): void }, host: string, id: string, tab?: string) => act(() => history.push(sessionPath(host, id, tab)));

describe("a session comes back on the section it was left on", () => {
  it("session 1 on Terminal → session 2 → back to session 1 lands on Terminal, not Activity", async () => {
    const backend = quietBackend();
    const one = await openSession(A, backend);
    await one.user.click(screen.getByRole("tab", { name: "Terminal" }));
    await waitFor(() => expect(lastTerm()).toBeDefined());

    const two = sessionByName(backend, B);
    goTo(one.history, two.host, two.id);
    await screen.findByRole("heading", { name: B });
    expect(selected("Activity")).toBe("true");

    goTo(one.history, one.s.host, one.s.id);
    await screen.findByRole("heading", { name: A });
    expect(selected("Terminal")).toBe("true");
    expect(selected("Activity")).toBe("false");
  });

  it("each session keeps its own section: session 2 is on its own default until it is changed", async () => {
    const backend = quietBackend();
    const one = await openSession(A, backend);
    await one.user.click(screen.getByRole("tab", { name: "Changes" }));
    const two = sessionByName(backend, B);
    goTo(one.history, two.host, two.id);
    await screen.findByRole("heading", { name: B });
    expect(selected("Activity")).toBe("true");
    expect(selected("Changes")).toBe("false");

    goTo(one.history, one.s.host, one.s.id);
    await screen.findByRole("heading", { name: A });
    expect(selected("Changes")).toBe("true");
    await one.user.click(screen.getByRole("tab", { name: "Config" }));
    goTo(one.history, two.host, two.id);
    await screen.findByRole("heading", { name: B });
    expect(selected("Activity")).toBe("true");
    goTo(one.history, one.s.host, one.s.id);
    await screen.findByRole("heading", { name: A });
    expect(selected("Config")).toBe("true");
  });

  it("an explicit section in the address wins over the remembered one, and becomes the remembered one", async () => {
    const backend = quietBackend();
    const one = await openSession(A, backend);
    await one.user.click(screen.getByRole("tab", { name: "Terminal" }));
    await waitFor(() => expect(lastTerm()).toBeDefined());

    // A deep link (or notification) to Changes while Terminal is remembered: Changes shows.
    goTo(one.history, one.s.host, one.s.id, "changes");
    await screen.findByRole("heading", { name: A });
    expect(selected("Changes")).toBe("true");

    // The address without a section now restores Changes, the one the explicit address set.
    goTo(one.history, one.s.host, one.s.id);
    await screen.findByRole("heading", { name: A });
    expect(selected("Changes")).toBe("true");
  });

  it("an explicit Activity in the address is remembered too (it is not mistaken for 'no section')", async () => {
    const backend = quietBackend();
    const one = await openSession(A, backend);
    await one.user.click(screen.getByRole("tab", { name: "Config" }));
    goTo(one.history, one.s.host, one.s.id, "activity");
    await screen.findByRole("heading", { name: A });
    expect(selected("Activity")).toBe("true");
    // The explicit Activity replaced Config as the remembered section: leaving and coming back lands on Activity.
    goTo(one.history, one.s.host, one.s.id);
    await screen.findByRole("heading", { name: A });
    expect(selected("Activity")).toBe("true");
  });

  it("a remembered section that no longer applies (Diagnostics with Developer mode off) opens Activity", async () => {
    const backend = quietBackend();
    const one = await openSession(A, backend);
    rememberTab(one.key, "diagnostics");
    goTo(one.history, one.s.host, one.s.id);
    await screen.findByRole("heading", { name: A });
    expect(selected("Activity")).toBe("true");
    expect(screen.queryByRole("tab", { name: "Diagnostics" })).toBeNull();
  });

  it("a subagent's transcript has no sections: it shows Activity and does not change the session's remembered section", async () => {
    const backend = quietBackend();
    const one = await openSession(A, backend);
    await one.user.click(screen.getByRole("tab", { name: "Terminal" }));
    await waitFor(() => expect(lastTerm()).toBeDefined());
    act(() => one.history.push(sessionPath(one.s.host, one.s.id, undefined, "toolu_none")));
    await screen.findByTestId("subagent-bar");
    expect(selected("Activity")).toBe("true");
    goTo(one.history, one.s.host, one.s.id);
    await screen.findByRole("heading", { name: A });
    expect(selected("Terminal")).toBe("true");
  });
});

describe("the remembered Terminal reattaches to the session's terminal", () => {
  it("coming back to a remembered Terminal attaches to the existing terminal: no second pty is started", async () => {
    const backend = quietBackend();
    const one = await openSession(A, backend);
    await one.user.click(screen.getByRole("tab", { name: "Terminal" }));
    await waitFor(() => expect(lastTerm()?.shown).toContain("$ "));
    expect(requests(backend, "pty.start")).toHaveLength(1);
    const ptys = () => backend.ptys.list(one.s.host).filter((p) => p.session === one.s.id).map((p) => p.id);
    const before = ptys();
    expect(before).toHaveLength(1);

    const two = sessionByName(backend, B);
    goTo(one.history, two.host, two.id);
    await screen.findByRole("heading", { name: B });
    goTo(one.history, one.s.host, one.s.id);
    await screen.findByRole("heading", { name: A });
    expect(selected("Terminal")).toBe("true");
    await waitFor(() => expect(lastTerm().shown).toContain("$ "));

    expect(requests(backend, "pty.start")).toHaveLength(1);
    expect(ptys()).toEqual(before);
  });
});
