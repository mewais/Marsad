import { describe, expect, it, vi } from "vitest";

/** xterm.js and its addons stand in (xterm needs a real canvas): what the terminal was built with is recorded. */
const rec = vi.hoisted(() => ({ options: null as Record<string, unknown> | null, addons: [] as { kind: string; args: unknown[] }[], unicode: { activeVersion: "6" } }));
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    unicode = rec.unicode;
    constructor(o: Record<string, unknown>) {
      rec.options = o;
    }
    loadAddon(a: { kind: string; args: unknown[] }) {
      rec.addons.push(a);
    }
    open() {}
  },
}));
const addon = (kind: string) => class {
  kind = kind;
  args: unknown[];
  constructor(...args: unknown[]) {
    this.args = args;
  }
  fit() {}
};
vi.mock("@xterm/addon-fit", () => ({ FitAddon: addon("fit") }));
vi.mock("@xterm/addon-search", () => ({ SearchAddon: addon("search") }));
vi.mock("@xterm/addon-web-links", () => ({ WebLinksAddon: addon("web-links") }));
vi.mock("@xterm/addon-unicode11", () => ({ Unicode11Addon: addon("unicode11") }));
vi.mock("@xterm/addon-clipboard", () => ({ ClipboardAddon: addon("clipboard") }));
vi.mock("@xterm/xterm/css/xterm.css", () => ({}));

describe("createTerminal: xterm.js with its addons", () => {
  it("loads fit, search, web links, unicode 11 and a write-only clipboard, with a 10000-line scrollback", async () => {
    const { createTerminal } = await import("../../src/features/session/tabs/xterm");
    const openLink = vi.fn();
    const { search } = createTerminal(document.createElement("div"), { theme: { background: "#000", foreground: "#fff", cursor: "#f00" }, openLink });
    expect(rec.options).toMatchObject({ scrollback: 10000, allowProposedApi: true });
    expect(rec.addons.map((a) => a.kind).sort()).toEqual(["clipboard", "fit", "search", "unicode11", "web-links"]);
    expect((search as unknown as { kind: string }).kind).toBe("search");
    expect(rec.unicode.activeVersion).toBe("11");

    // A clicked link goes to the app's external-link path.
    const links = rec.addons.find((a) => a.kind === "web-links")!;
    (links.args[0] as (e: MouseEvent, uri: string) => void)(new MouseEvent("click"), "https://example.com/x");
    expect(openLink).toHaveBeenCalledWith("https://example.com/x");

    // OSC 52: the shell may write the clipboard, never read it.
    const provider = rec.addons.find((a) => a.kind === "clipboard")!.args[0] as { readText: (s: string) => unknown; writeText: (s: string, t: string) => Promise<void> };
    const writeText = vi.fn(async () => undefined);
    const readText = vi.fn(async () => "secret");
    Object.defineProperty(navigator, "clipboard", { value: { writeText, readText }, configurable: true });
    await provider.writeText("c", "yanked");
    expect(writeText).toHaveBeenCalledWith("yanked");
    expect(await provider.readText("c")).toBe("");
    expect(readText).not.toHaveBeenCalled();
  });
});
