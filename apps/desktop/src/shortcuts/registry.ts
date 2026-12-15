import { createStore } from "../lib/store";

export interface Shortcut {
  id: string;
  /** One key chord each: "alt+1", "mod+k", "mod+shift+n", "mod+/", "enter". Modifiers in the order mod, alt, shift. */
  keys: string[];
  title: string;
  group: string;
  run: (e: KeyboardEvent) => void;
  /** Return false to let the key through (e.g. no row selected). */
  when?: () => boolean;
  /** Also fire while typing in an input / textarea. */
  allowInInput?: boolean;
  /** Higher wins when two shortcuts share a key (an open gate beats list navigation). */
  priority?: number;
}

export const shortcutStore = createStore<Shortcut[]>([]);

export function registerShortcut(s: Shortcut): () => void {
  shortcutStore.set((l) => [...l.filter((x) => x.id !== s.id), s]);
  return () => shortcutStore.set((l) => l.filter((x) => x !== s));
}

/**
 * "mod+k", "alt+1", "mod+shift+n", "enter", "mod+/" ... from a keyboard event.
 * With Alt held, a letter or digit is read from the physical key (`code`): on macOS Option+1 reports
 * "¡" as `key`, so the chord would otherwise never match.
 */
export function chordOf(e: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey"> & { code?: string }): string {
  let k = e.key;
  if (k === " ") k = "space";
  k = k.toLowerCase();
  const physical = e.altKey ? /^(?:Key|Digit)([A-Z0-9])$/.exec(e.code ?? "") : null;
  if (physical) k = physical[1].toLowerCase();
  const isLetter = /^[a-z]$/.test(k);
  const parts: string[] = [];
  if (e.ctrlKey || e.metaKey) parts.push("mod");
  if (e.altKey) parts.push("alt");
  if (e.shiftKey && (isLetter || k.length > 1)) parts.push("shift");
  parts.push(k);
  return parts.join("+");
}

/** The key goes to a text field (an input, a textarea, a select, editable content). */
export const isTyping = (t: EventTarget | null) => {
  const el = t as HTMLElement | null;
  if (!el || !el.tagName) return false;
  return el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable;
};

/** The element that holds a terminal: keys typed in it belong to the shell. */
export const TERMINAL_SELECTOR = ".xterm-box";

/** The key was typed in a terminal. */
export const inTerminal = (t: EventTarget | null) => !!(t as Element | null)?.closest?.(TERMINAL_SELECTOR);

/**
 * One global listener for single-chord shortcuts. Rules, by chord:
 * - a plain key (letter, digit, "?", "/") or an Alt chord acts only outside text fields and modals,
 *   so typing never triggers it; Alt also types characters on some layouts, so it is not taken from a text field;
 * - a Ctrl/Cmd ("mod+") chord acts everywhere, including text fields and modals, unless a shortcut
 *   opts out; the matched key is prevented so the WebView/browser does not also act on it.
 * A shortcut with `allowInInput` acts in text fields too (Enter in a gate's answer, Ctrl+K).
 * In a terminal every key belongs to the shell (Esc for vim, Ctrl+K/E/N for readline, Alt+digits)
 * except Ctrl+Shift chords; Ctrl+Shift+V is the terminal's paste and is never taken from it.
 */
export function installShortcuts(target: Document = document): () => void {
  const onKey = (e: KeyboardEvent) => {
    if (e.defaultPrevented || e.isComposing) return;
    const chord = chordOf(e);
    if (["mod", "shift", "alt", "control", "meta"].includes(chord)) return;
    if (inTerminal(e.target) && (!(e.ctrlKey || e.metaKey) || !e.shiftKey || chord === "mod+shift+v")) return;
    const modal = !!target.querySelector('[aria-modal="true"]');
    const typing = isTyping(e.target);
    const list = [...shortcutStore.get()].sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));
    for (const s of list) {
      if (s.keys[0] !== chord) continue;
      if (modal && !chord.startsWith("mod+")) continue;
      if (typing && !s.allowInInput && !chord.startsWith("mod+")) continue;
      if (s.when && !s.when()) continue;
      e.preventDefault();
      s.run(e);
      return;
    }
  };
  target.addEventListener("keydown", onKey);
  return () => target.removeEventListener("keydown", onKey);
}

export const prettyKey = (k: string): string =>
  k.split("+").map((p) => (p === "mod" ? "Ctrl" : p === "shift" ? "⇧" : p === "alt" ? "Alt" : p === "enter" ? "Enter" : p === "escape" ? "Esc" : p === "arrowup" ? "↑" : p === "arrowdown" ? "↓" : p.length === 1 ? p.toUpperCase() : p)).join(" ");
