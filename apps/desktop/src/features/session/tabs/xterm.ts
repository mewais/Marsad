/** Code-split: xterm.js and its addons load only when a terminal opens. */
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { SearchAddon } from "@xterm/addon-search";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { ClipboardAddon, type IClipboardProvider } from "@xterm/addon-clipboard";
import "@xterm/xterm/css/xterm.css";

export const SCROLLBACK_LINES = 10000;

/**
 * OSC 52 from the shell may set the system clipboard (what `tmux`/`vim` yank does) but never read
 * it: a program in the terminal must not learn what the user copied elsewhere.
 */
const writeOnlyClipboard: IClipboardProvider = {
  readText: () => "",
  writeText: async (_sel, text) => navigator.clipboard.writeText(text),
};

export interface TerminalOptions {
  theme: { background: string; foreground: string; cursor: string };
  /** Opens a clicked link the way the rest of the app opens external links. */
  openLink: (url: string) => void;
}

export function createTerminal(el: HTMLElement, opts: TerminalOptions) {
  // Proposed API: the unicode11 addon needs it (wide/emoji cell widths).
  const term = new Terminal({ fontFamily: "'JetBrains Mono', ui-monospace, monospace", fontSize: 12.5, cursorBlink: true, scrollback: SCROLLBACK_LINES, theme: opts.theme, allowProposedApi: true });
  const fit = new FitAddon();
  const search = new SearchAddon();
  term.loadAddon(fit);
  term.loadAddon(search);
  term.loadAddon(new WebLinksAddon((_e, uri) => opts.openLink(uri)));
  term.loadAddon(new Unicode11Addon());
  term.unicode.activeVersion = "11";
  term.loadAddon(new ClipboardAddon(writeOnlyClipboard));
  term.open(el);
  fit.fit();
  return { term, fit, search };
}
