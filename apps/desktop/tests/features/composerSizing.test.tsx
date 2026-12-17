import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FixtureBackend } from "../../src/bridge/fixture/FixtureBackend";
import { PROMPT_MAX_LINES, promptHeight } from "../../src/features/session/Composer";
import { setDraft } from "../../src/features/session/draft";
import { quietBackend, renderApp, sessionByName } from "../helpers";

// jsdom/happy-dom do not lay text out, so the box's measurable geometry is modelled: a line is LH px, the padding is
// the stylesheet's 10px top + 4px bottom, and a logical line wraps every COLS characters. scrollHeight is then the content's
// height, as a browser reports it.
const LH = 18;
const PAD = 14;
let COLS = 40;

const rowsOf = (value: string) => value.split("\n").reduce((n, line) => n + Math.max(1, Math.ceil(line.length / COLS)), 0);
const linesHeight = (rows: number) => rows * LH + PAD;
const CAP = PROMPT_MAX_LINES * LH + PAD;

const A = "upgrade-tauri-2-5";
const box = () => screen.findByRole("textbox", { name: "Message" }) as Promise<HTMLTextAreaElement>;
const heightOf = (ta: HTMLTextAreaElement) => ta.style.height;

/** The prompts the composer sent to the session, in order. */
const sentPrompts = (backend: FixtureBackend) =>
  backend.requests
    .filter((r) => r.method === "session.command")
    .map((r) => (r.params as { command: { command: string; text?: string } }).command)
    .filter((c) => c.command === "prompt")
    .map((c) => c.text);

function mockLayout() {
  const real = globalThis.getComputedStyle.bind(globalThis);
  // The real computed style, with only the box metrics of a textarea overridden (other code reads the style too).
  const metrics: Record<string, string> = { lineHeight: `${LH}px`, fontSize: "13px", paddingTop: "10px", paddingBottom: "4px" };
  vi.spyOn(globalThis, "getComputedStyle").mockImplementation(((el: Element, pseudo?: string | null) => {
    const cs = real(el, pseudo);
    if (!(el instanceof HTMLTextAreaElement)) return cs;
    return new Proxy(cs, {
      get(target, prop) {
        if (typeof prop === "string" && prop in metrics) return metrics[prop];
        const v = Reflect.get(target, prop, target);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
  }) as typeof getComputedStyle);
  Object.defineProperty(HTMLTextAreaElement.prototype, "scrollHeight", {
    configurable: true,
    get(this: HTMLTextAreaElement) {
      // The hidden mirror is off-screen and has no clientWidth unless the test gives it one; default to the live textarea's
      // width so the mirror measures the same wrapping.
      if (this.clientWidth === 0) this.style.width = "400px";
      return linesHeight(rowsOf(this.value));
    },
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete (HTMLTextAreaElement.prototype as { scrollHeight?: number }).scrollHeight;
  COLS = 40;
});

async function openA(backend = quietBackend()) {
  mockLayout();
  const s = sessionByName(backend, A);
  const mounted = await renderApp(`/session/${s.host}/${s.id}`, backend);
  await screen.findByRole("heading", { name: A });
  return { ...mounted, s, backend };
}

const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join("\n");

describe("promptHeight (pure sizing rule)", () => {
  it("content shorter than the cap takes its own height and does not scroll", () => {
    expect(promptHeight(linesHeight(3), LH, PAD)).toEqual({ height: linesHeight(3), scrolls: false });
  });

  it("content at the cap fits exactly and does not scroll", () => {
    expect(promptHeight(CAP, LH, PAD)).toEqual({ height: CAP, scrolls: false });
  });

  it("content past the cap holds at the cap and scrolls", () => {
    expect(promptHeight(linesHeight(20), LH, PAD)).toEqual({ height: CAP, scrolls: true });
  });
});

describe("composer grows with its text", () => {
  it("grows line by line as newlines are typed, and with wrapped lines", async () => {
    await openA();
    const ta = await box();
    const empty = heightOf(ta);
    expect(empty).toBe(`${linesHeight(1)}px`);

    fireEvent.change(ta, { target: { value: lines(3) } });
    expect(heightOf(ta)).toBe(`${linesHeight(3)}px`);

    fireEvent.change(ta, { target: { value: lines(5) } });
    expect(heightOf(ta)).toBe(`${linesHeight(5)}px`);

    // One logical line of 100 characters wraps to three rows at 40 columns.
    fireEvent.change(ta, { target: { value: "x".repeat(100) } });
    expect(heightOf(ta)).toBe(`${linesHeight(3)}px`);
  });

  it("typing that changes nothing in the composer height does not change the transcript scroll position", async () => {
    await openA();
    const ta = await box();
    const list = document.querySelector(".transcript") as HTMLElement;
    const before = list.scrollTop;

    fireEvent.change(ta, { target: { value: "ab" } });
    expect(heightOf(ta)).toBe(`${linesHeight(1)}px`);
    expect(list.scrollTop).toBe(before);

    fireEvent.change(ta, { target: { value: "abc" } });
    expect(heightOf(ta)).toBe(`${linesHeight(1)}px`);
    expect(list.scrollTop).toBe(before);
  });

  it("when the composer grows by a line while following, the transcript stays pinned to the bottom", async () => {
    await openA();
    const ta = await box();
    const list = document.querySelector(".transcript") as HTMLElement;
    await waitFor(() => expect(list.scrollTop).toBe(list.scrollHeight - list.clientHeight));

    fireEvent.change(ta, { target: { value: lines(3) } });
    expect(heightOf(ta)).toBe(`${linesHeight(3)}px`);
    await waitFor(() => expect(list.scrollTop).toBe(list.scrollHeight - list.clientHeight));
  });

  it("when not following (user scrolled up), a composer resize does not move the user's position", async () => {
    await openA();
    const ta = await box();
    const list = document.querySelector(".transcript") as HTMLElement;
    await waitFor(() => expect(list.scrollTop).toBe(list.scrollHeight - list.clientHeight));

    // Scroll up to leave the bottom.
    act(() => {
      list.scrollTop = Math.max(0, list.scrollTop - 200);
      fireEvent.scroll(list);
    });
    const held = list.scrollTop;

    fireEvent.change(ta, { target: { value: lines(5) } });
    expect(heightOf(ta)).toBe(`${linesHeight(5)}px`);
    expect(list.scrollTop).toBe(held);
  });
});

describe("composer caps at 8 lines and then scrolls", () => {
  it("at 8 lines it is at the cap without scrolling; past 8 it holds the cap and overflows auto", async () => {
    await openA();
    const ta = await box();

    fireEvent.change(ta, { target: { value: lines(8) } });
    expect(heightOf(ta)).toBe(`${CAP}px`);
    expect(ta.style.overflowY).toBe("hidden");

    fireEvent.change(ta, { target: { value: lines(12) } });
    expect(heightOf(ta)).toBe(`${CAP}px`);
    expect(ta.style.overflowY).toBe("auto");
  });
});

describe("composer shrinks back", () => {
  it("shrinks after text is deleted, back to the single-line height and without scrolling", async () => {
    await openA();
    const ta = await box();
    const single = heightOf(ta);

    fireEvent.change(ta, { target: { value: lines(12) } });
    expect(ta.style.overflowY).toBe("auto");

    fireEvent.change(ta, { target: { value: "a" } });
    expect(heightOf(ta)).toBe(single);
    expect(ta.style.overflowY).toBe("hidden");
  });

  it("resets to the single-line height after a send", async () => {
    const user = userEvent.setup();
    const { backend } = await openA();
    const ta = await box();
    const single = heightOf(ta);

    fireEvent.change(ta, { target: { value: lines(10) } });
    expect(heightOf(ta)).toBe(`${CAP}px`);

    await user.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(sentPrompts(backend)).toEqual([lines(10)]));
    await waitFor(() => expect(ta).toHaveValue(""));
    expect(heightOf(ta)).toBe(single);
    expect(ta.style.overflowY).toBe("hidden");
  });
});

describe("composer re-measures", () => {
  it("a restored draft is sized on mount, to the cap when it is long", async () => {
    // renderApp clears the drafts, so the draft is written while A is open, then the box is remounted by leaving A and returning.
    const { history, s, backend } = await openA();
    const other = sessionByName(backend, "docs-search-index");
    setDraft(`${s.host}/${s.id}`, { text: lines(12), files: [] });
    history.push(`/session/${other.host}/${other.id}`);
    await screen.findByRole("heading", { name: "docs-search-index" });
    history.push(`/session/${s.host}/${s.id}`);
    await screen.findByRole("heading", { name: A });
    const ta = await box();
    expect(ta).toHaveValue(lines(12));
    expect(heightOf(ta)).toBe(`${CAP}px`);
    expect(ta.style.overflowY).toBe("auto");
  });

  it("a width change re-wraps the text and re-sizes the box", async () => {
    const observers: ResizeObserverCallback[] = [];
    class FakeRO {
      constructor(cb: ResizeObserverCallback) {
        observers.push(cb);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", FakeRO);
    await openA();
    const ta = await box();
    const frame = ta.closest(".composer") as HTMLElement;
    fireEvent.change(ta, { target: { value: "y".repeat(30) } });
    expect(heightOf(ta)).toBe(`${linesHeight(1)}px`);

    // The box narrows: 30 characters now wrap to two rows.
    COLS = 20;
    Object.defineProperty(frame, "clientWidth", { configurable: true, get: () => 300 });
    act(() => observers.forEach((cb) => cb([], {} as ResizeObserver)));
    expect(heightOf(ta)).toBe(`${linesHeight(2)}px`);
  });
});
