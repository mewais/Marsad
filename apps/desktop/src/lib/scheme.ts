/**
 * Colour schemes for the transcript and a few shell items.
 *
 * A scheme is Marsad's own format: ~25 opaque colours with fixed roles (no alpha — opacity belongs
 * to the window-background setting in tokens.css). The built-ins are Marsad Dark and Marsad Light;
 * everything else is an importer. We import VS Code colour themes (`fromVsCode`): only they carry
 * surface levels, borders, link and inline-code colours and syntax colours.
 *
 * `applyScheme` turns a scheme into CSS custom properties on the document root. It sets the base
 * palette (`--win`, `--surface`, `--fg`, `--accent`, …), the opaque bases the translucency
 * color-mix reads (`--c-win`, `--c-sf`, …) and the richer markdown roles (`--md-heading`,
 * `--md-link`, `--md-code`, `--user-bg`, `--syn-*`, …). It never sets the translucency layers
 * themselves (`--paper`, `--card`, `--code-bg`, `--code-head`): tokens.css owns those, computed by
 * CSS calc from the window opacity so the glass slider stays live.
 *
 * Contrast safety (recommendation): muted and faint are derived from the text colour, and imported
 * low-contrast themes are lifted toward the scheme's own window colour until body/muted/faint reach
 * WCAG targets. This is glass-independent (it uses the opaque window colour, and the reading layer
 * always stays more opaque than the window), so switching does not depend on the slider.
 */

export type SchemeKind = "dark" | "light";

/** ~25 opaque colours with fixed roles. */
export interface Scheme {
  id: string;
  name: string;
  kind: SchemeKind;
  /** `true` for an imported scheme (persisted in the settings store). */
  imported?: boolean;
  win: string;
  panel: string;
  hover: string;
  sunken: string;
  raised: string;
  line: string;
  line2: string;
  fg: string;
  fg2: string;
  fg3: string;
  accent: string;
  accentFg: string;
  onNeeds: string;
  needs: string;
  failed: string;
  done: string;
  working: string;
  badge: string;
  syn: { comment: string; keyword: string; string: string; number: string; function: string; type: string; variable: string };
  /** Inline-code tint (`textPreformat.foreground`). */
  mdCode: string;
}

/* ----------------------------------------------------------------- colour maths (sRGB) */

type RGB = [number, number, number];

function hex(h: string): RGB {
  let s = h.replace("#", "");
  if (s.length === 3) s = s.split("").map((x) => x + x).join("");
  return [0, 2, 4].map((i) => parseInt(s.slice(i, i + 2), 16)) as RGB;
}
function toHex(c: RGB): string {
  return "#" + c.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0")).join("");
}
function mix(a: RGB, b: RGB, t: number): RGB {
  return a.map((v, i) => v + (b[i] - v) * t) as RGB;
}
function lum(c: RGB): number {
  const [r, g, b] = c.map((v) => {
    const x = v / 255;
    return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a: RGB, b: RGB): number {
  const x = lum(a), y = lum(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}
function chroma(c: RGB): number {
  return Math.max(...c) - Math.min(...c);
}
function hue([r, g, b]: RGB): number {
  const mx = Math.max(r, g, b), d = mx - Math.min(r, g, b);
  if (!d) return 0;
  const h = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return (h * 60 + 360) % 360;
}
/** Move `fg` toward `pole` (white on dark, black on light) until it reaches `target`:1 on `bg`. */
function lift(fg: RGB, bg: RGB, target: number, pole: RGB): RGB {
  for (let t = 0; t <= 1.0001; t += 0.02) {
    const c = mix(fg, pole, t);
    if (contrast(c, bg) >= target) return c;
  }
  return pole;
}
/* ----------------------------------------------------------------- built-ins */

export const MARSAD_DARK: Scheme = {
  id: "marsad-dark", name: "Marsad Dark", kind: "dark",
  win: "#10141a", panel: "#141920", hover: "#191f28", sunken: "#0b0e12", raised: "#1f2632", line: "#242b37", line2: "#323b4a",
  fg: "#e7ebf1", fg2: "#a2acbb", fg3: "#7d8798", accent: "#86a3ff", accentFg: "#0b1020", onNeeds: "#1d1404",
  needs: "#f2ae45", failed: "#f2695c", done: "#52c992", working: "#4cc0e4", badge: "#e0957a",
  syn: { comment: "#7d8798", keyword: "#ae98f5", string: "#52c992", number: "#f2ae45", function: "#86a3ff", type: "#4cc0e4", variable: "#e0957a" },
  mdCode: "#e9a5cd",
};

export const MARSAD_LIGHT: Scheme = {
  id: "marsad-light", name: "Marsad Light", kind: "light",
  win: "#f6f7fa", panel: "#ffffff", hover: "#f4f6f9", sunken: "#eef1f5", raised: "#ffffff", line: "#e0e4eb", line2: "#c9d0db",
  fg: "#141a24", fg2: "#4a5466", fg3: "#5f6a7c", accent: "#3b5bdb", accentFg: "#ffffff", onNeeds: "#ffffff",
  needs: "#9a5b00", failed: "#c2321f", done: "#147a4d", working: "#0a6f93", badge: "#b4532f",
  syn: { comment: "#5f6a7c", keyword: "#6a4fd0", string: "#147a4d", number: "#9a5b00", function: "#3b5bdb", type: "#0a6f93", variable: "#b4532f" },
  mdCode: "#a8346f",
};

export const BUILTINS: Scheme[] = [MARSAD_DARK, MARSAD_LIGHT];

/* ----------------------------------------------------------------- VS Code JSONC import */

/**
 * Strip JSONC: `//` line comments, `/* *​/` block comments and trailing commas, leaving string
 * literals untouched. A minimal scanner (no regex that could eat a comment marker inside a string).
 */
export function stripJsonc(text: string): string {
  let out = "";
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i];
    if (c === '"') {
      // copy the whole string literal, respecting escapes
      out += c;
      i++;
      while (i < n) {
        const d = text[i];
        out += d;
        if (d === "\\") { out += text[i + 1] ?? ""; i += 2; continue; }
        i++;
        if (d === '"') break;
      }
      continue;
    }
    if (c === "/" && text[i + 1] === "/") {
      i += 2;
      while (i < n && text[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < n && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    out += c;
    i++;
  }
  // drop trailing commas: a comma followed only by whitespace before a } or ]
  return out.replace(/,(\s*[}\]])/g, "$1");
}

export class ThemeImportError extends Error {}

interface VsCodeTheme {
  name?: string;
  type?: string;
  colors?: Record<string, string>;
  tokenColors?: { scope?: string | string[]; settings?: { foreground?: string; fontStyle?: string } }[];
  include?: string;
}

/** Parse JSONC theme text into an object; names the file in the error. `include` is ignored. */
export function parseTheme(text: string, file = "theme.json"): VsCodeTheme {
  let raw: unknown;
  try {
    raw = JSON.parse(stripJsonc(text));
  } catch (e) {
    throw new ThemeImportError(`${file}: not valid JSON/JSONC (${e instanceof Error ? e.message : String(e)})`);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new ThemeImportError(`${file}: not a theme object`);
  return raw as VsCodeTheme;
}

/** A colour as the importer accepts one: `#` and 3 to 8 hex digits. Nothing else reaches a CSS variable. */
const HEX_RE = /^#[0-9a-fA-F]{3,8}$/;
const isColour = (v: unknown): v is string => typeof v === "string" && HEX_RE.test(v);
const hexOf = (v: string | undefined): string | undefined => (isColour(v) ? v.slice(0, 7) : undefined);

/**
 * VS Code colour theme → Marsad scheme. Every role has a fallback chain; alpha in the source is
 * dropped. Status colours carry meaning, so they are hue-locked: a theme colour is used only when it
 * is in the role's hue band. Low-contrast text/syntax is lifted against the window colour.
 */
export function fromVsCode(theme: VsCodeTheme, id: string): Scheme {
  const colors = theme.colors ?? {};
  const col = (...keys: string[]): string | undefined => {
    for (const k of keys) { const v = hexOf(colors[k]); if (v) return v; }
    return undefined;
  };
  const tok = (...scopes: string[]): string | undefined => {
    for (const s of scopes) {
      for (const r of theme.tokenColors ?? []) {
        const sc = ([] as string[]).concat(r.scope ?? []);
        if (sc.includes(s) && r.settings?.foreground) { const v = hexOf(r.settings.foreground); if (v) return v; }
      }
    }
    return undefined;
  };
  const kind: SchemeKind = theme.type === "light" || theme.type === "hc-light" ? "light" : "dark";
  const m = (a: string, b: string, p: number) => toHex(mix(hex(a), hex(b), p));

  const win = col("editor.background") ?? (kind === "dark" ? "#1e1e1e" : "#ffffff");
  const fg0 = col("editor.foreground", "foreground") ?? (kind === "dark" ? "#d4d4d4" : "#1f1f1f");
  const line = col("panel.border", "editorGroup.border", "sideBar.border") ?? m(win, fg0, 0.16);
  const pole = hex(kind === "dark" ? "#ffffff" : "#000000");
  const winRGB = hex(win);

  // The accent must be a colour: many themes have a grey focus ring and grey buttons.
  const accent = ["textLink.foreground", "button.background", "focusBorder", "terminal.ansiBlue"]
    .map((k) => col(k))
    .find((c) => c && chroma(hex(c)) > 60) ?? fg0;

  const status = (keys: string[], lo: number, hi: number, dark: string, light: string): string => {
    const found = keys.map((k) => col(k)).find((c) => {
      if (!c || chroma(hex(c)) < 50) return false;
      const h = hue(hex(c));
      return lo <= hi ? h >= lo && h <= hi : h >= lo || h <= hi;
    });
    return found ?? (kind === "dark" ? dark : light);
  };

  // Lift the reading text against the opaque window colour (the reading layer always stays more
  // opaque than the window, so this is a safe lower bound).
  const fg = toHex(lift(hex(fg0), winRGB, 7, pole));
  const fg2 = toHex(lift(hex(m(fg0, win, 0.22)), winRGB, 4.5, pole));
  const fg3 = toHex(lift(hex(m(fg0, win, 0.42)), winRGB, 3.6, pole));
  const liftSyn = (c: string, target: number) => toHex(lift(hex(c), hex(col("textCodeBlock.background", "input.background") ?? win), target, pole));

  return {
    id, name: `${theme.name ?? id} (imported)`, kind, imported: true,
    win,
    panel: col("sideBar.background", "editorWidget.background") ?? win,
    hover: col("list.hoverBackground", "editor.lineHighlightBackground") ?? m(win, fg0, 0.06),
    sunken: col("textCodeBlock.background", "input.background", "terminal.background") ?? m(win, kind === "dark" ? "#000000" : fg0, kind === "dark" ? 0.25 : 0.05),
    raised: col("editorWidget.background", "dropdown.background", "menu.background") ?? m(win, fg0, 0.08),
    line, line2: m(line, fg0, 0.22),
    fg, fg2, fg3,
    accent: toHex(lift(hex(accent), winRGB, 3, pole)), accentFg: kind === "dark" ? "#0b1020" : "#ffffff", onNeeds: kind === "dark" ? "#1d1404" : "#ffffff",
    needs: status(["terminal.ansiYellow", "editorWarning.foreground", "list.warningForeground"], 20, 65, "#f2ae45", "#9a5b00"),
    failed: status(["terminal.ansiRed", "editorError.foreground"], 340, 20, "#f2695c", "#c2321f"),
    done: status(["terminal.ansiGreen", "gitDecoration.addedResourceForeground"], 75, 170, "#52c992", "#147a4d"),
    working: status(["terminal.ansiCyan", "terminal.ansiBlue"], 170, 260, "#4cc0e4", "#0a6f93"),
    badge: col("terminal.ansiMagenta") ?? accent,
    syn: {
      comment: liftSyn(tok("comment") ?? m(fg0, win, 0.45), 3.6),
      keyword: liftSyn(tok("keyword", "storage") ?? fg0, 4.5),
      string: liftSyn(tok("string") ?? fg0, 4.5),
      number: liftSyn(tok("constant.numeric", "constant") ?? fg0, 4.5),
      function: liftSyn(tok("entity.name.function", "support.function") ?? fg0, 4.5),
      type: liftSyn(tok("entity.name.type", "entity.name.class", "support.type") ?? fg0, 4.5),
      variable: liftSyn(tok("variable") ?? fg0, 4.5),
    },
    mdCode: liftSyn(col("textPreformat.foreground") ?? tok("string") ?? fg0, 4.5),
  };
}

/** The colour fields of a {@link Scheme}, and the syntax roles, as `applyScheme` and the store read them. */
const COLOUR_FIELDS = [
  "win", "panel", "hover", "sunken", "raised", "line", "line2", "fg", "fg2", "fg3", "accent", "accentFg",
  "onNeeds", "needs", "failed", "done", "working", "badge", "mdCode",
] as const;
const SYN_FIELDS = ["comment", "keyword", "string", "number", "function", "type", "variable"] as const;

/**
 * Is `x` a well-formed scheme? Used for schemes read back from storage, which any code on the
 * origin can write: every colour must pass the importer's colour check, and the kind and id must
 * have their types. Nothing else is trusted.
 */
export function isScheme(x: unknown): x is Scheme {
  if (!x || typeof x !== "object") return false;
  const s = x as Record<string, unknown>;
  if (typeof s.id !== "string" || !s.id || typeof s.name !== "string") return false;
  if (s.kind !== "dark" && s.kind !== "light") return false;
  if (s.imported !== undefined && typeof s.imported !== "boolean") return false;
  if (!COLOUR_FIELDS.every((k) => isColour(s[k]))) return false;
  const syn = s.syn;
  if (!syn || typeof syn !== "object") return false;
  return SYN_FIELDS.every((k) => isColour((syn as Record<string, unknown>)[k]));
}

/** Import a VS Code theme from its JSONC text, giving it a stable id. */
export function importVsCodeTheme(text: string, file = "theme.json"): Scheme {
  const theme = parseTheme(text, file);
  const base = (theme.name ?? file.replace(/\.[^.]+$/, "")) || "imported";
  const id = "vscode:" + base.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") + ":" + Date.now().toString(36);
  return fromVsCode(theme, id);
}

/* ----------------------------------------------------------------- apply to the DOM */

/** Every CSS variable `applyScheme` sets, so a switch can clear the previous one cleanly. */
const VARS = [
  "--bg", "--win", "--surface", "--surface-2", "--raised", "--sunken", "--line", "--line-2",
  "--c-bg", "--c-win", "--c-sf", "--c-sf2", "--c-sunken", "--c-raised",
  "--fg", "--fg-2", "--fg-3", "--fg-strong",
  "--accent", "--accent-strong", "--accent-fg", "--accent-bg",
  "--on-needs", "--idle", "--idle-bg", "--ended",
  "--needs", "--needs-bg", "--needs-line", "--failed", "--failed-bg", "--failed-line",
  "--done", "--done-bg", "--done-line", "--working", "--working-bg", "--working-line",
  "--add", "--add-bg", "--del", "--del-bg",
  "--drv-0",
  "--md-heading", "--md-link", "--md-code", "--chip", "--chip-line",
  "--user-bg", "--user-line", "--user-chip", "--gate-bg", "--quote-bg", "--zebra",
  "--syn-comment", "--syn-keyword", "--syn-string", "--syn-number", "--syn-function", "--syn-type", "--syn-variable",
];

/** Translucent `rgb()` string. */
const rgba = (c: RGB, a = 1) =>
  a >= 1 ? `rgb(${c.map(Math.round).join(" ")})` : `rgb(${c.map(Math.round).join(" ")} / ${+a.toFixed(3)})`;

/** Idle's base colour per scheme kind; the same values as the `--idle` tokens in tokens.css. */
export const IDLE_BASE_DARK = "#8fb3dc";
export const IDLE_BASE_LIGHT = "#3d6289";

/** The full variable set for a scheme, as a name→value map (also used by tests). */
export function schemeVars(s: Scheme): Record<string, string> {
  const dark = s.kind === "dark";
  const C = {
    win: hex(s.win), panel: hex(s.panel), hover: hex(s.hover), sunken: hex(s.sunken), raised: hex(s.raised),
    line: hex(s.line), line2: hex(s.line2), fg: hex(s.fg), fg2: hex(s.fg2), fg3: hex(s.fg3),
    accent: hex(s.accent), needs: hex(s.needs), failed: hex(s.failed), done: hex(s.done), working: hex(s.working),
    badge: hex(s.badge), mdCode: hex(s.mdCode),
  };
  const pole = hex(dark ? "#ffffff" : "#000000");
  const strong = lift(mix(C.fg, pole, 0.55), C.win, 9, pole);
  // Idle is a fixed steel blue, never the accent: it must read differently from "working" and from
  // the accent. The pill background is the same colour at low alpha (tokens.css matches these values).
  const idleBase = hex(dark ? IDLE_BASE_DARK : IDLE_BASE_LIGHT);
  const idle = lift(idleBase, mix(C.win, idleBase, 0.12), 4.5, pole);
  // Ended is the neutral grey of the secondary text, lifted to 4.5:1 on the window.
  const ended = lift(C.fg3, C.win, 4.5, pole);
  const v: Record<string, string> = {
    "--bg": s.win, "--win": s.win, "--surface": s.panel, "--surface-2": s.hover, "--raised": s.raised, "--sunken": s.sunken,
    "--line": s.line, "--line-2": s.line2,
    // opaque bases the translucency color-mix reads
    "--c-bg": s.win, "--c-win": s.win, "--c-sf": s.panel, "--c-sf2": s.hover, "--c-sunken": s.sunken, "--c-raised": s.raised,
    "--fg": s.fg, "--fg-2": s.fg2, "--fg-3": s.fg3, "--fg-strong": toHex(strong),
    "--accent": s.accent, "--accent-strong": toHex(mix(C.accent, C.fg, 0.12)), "--accent-fg": s.accentFg,
    "--accent-bg": rgba(C.accent, dark ? 0.13 : 0.09),
    "--on-needs": s.onNeeds, "--idle": toHex(idle), "--idle-bg": rgba(idle, dark ? 0.12 : 0.1), "--ended": toHex(ended),
    "--needs": s.needs, "--needs-bg": rgba(C.needs, 0.13), "--needs-line": rgba(C.needs, 0.45),
    "--failed": s.failed, "--failed-bg": rgba(C.failed, 0.13), "--failed-line": rgba(C.failed, 0.45),
    "--done": s.done, "--done-bg": rgba(C.done, 0.12), "--done-line": rgba(C.done, 0.4),
    "--working": s.working, "--working-bg": rgba(C.working, 0.12), "--working-line": rgba(C.working, 0.4),
    "--add": s.done, "--add-bg": rgba(C.done, 0.1), "--del": s.failed, "--del-bg": rgba(C.failed, 0.1),
    "--drv-0": s.badge,
    // richer markdown roles
    "--md-heading": toHex(strong), "--md-link": s.accent, "--md-code": s.mdCode,
    "--chip": toHex(mix(C.sunken, C.mdCode, 0.08)), "--chip-line": toHex(mix(C.line, C.mdCode, 0.22)),
    // the user's prompt card: the accent mixed into the panel colour
    "--user-bg": toHex(mix(C.panel, C.accent, dark ? 0.2 : 0.1)),
    "--user-line": toHex(mix(C.line2, C.accent, 0.45)),
    "--user-chip": toHex(mix(C.sunken, C.accent, 0.1)),
    "--gate-bg": toHex(mix(C.panel, C.needs, dark ? 0.13 : 0.1)),
    "--quote-bg": rgba(C.accent, dark ? 0.08 : 0.05),
    "--zebra": rgba(C.hover, dark ? 0.5 : 0.7),
    "--syn-comment": s.syn.comment, "--syn-keyword": s.syn.keyword, "--syn-string": s.syn.string,
    "--syn-number": s.syn.number, "--syn-function": s.syn.function, "--syn-type": s.syn.type, "--syn-variable": s.syn.variable,
  };
  return v;
}

/**
 * Paint a scheme (or clear overrides to fall back to tokens.css when `null`). A value that is not a
 * well-formed scheme is treated as `null`: only validated colours ever reach a CSS variable.
 */
export function applyScheme(s: Scheme | null) {
  const el = document.documentElement;
  if (!s || !isScheme(s)) {
    for (const k of VARS) el.style.removeProperty(k);
    el.style.removeProperty("color-scheme");
    el.removeAttribute("data-scheme");
    return;
  }
  const v = schemeVars(s);
  for (const [k, val] of Object.entries(v)) el.style.setProperty(k, val);
  el.setAttribute("data-scheme", s.kind);
  el.style.colorScheme = s.kind;
}

/* ----------------------------------------------------------------- choice + persistence */

/** The scheme setting: a built-in id, an imported id, or `auto` (follow the Theme setting). */
export const DEFAULT_SCHEME = "auto";
const KEY_CHOICE = "marsad.scheme";
const KEY_CUSTOM = "marsad.scheme.custom";

export function loadSchemeChoice(): string {
  try {
    return localStorage.getItem(KEY_CHOICE) || DEFAULT_SCHEME;
  } catch {
    return DEFAULT_SCHEME;
  }
}

/**
 * The imported schemes in storage. Storage is not trusted: entries that are not well-formed schemes
 * are dropped, and when any were dropped the cleaned list is written back so they do not return.
 */
export function loadCustomSchemes(): Scheme[] {
  let raw: string | null;
  try {
    raw = localStorage.getItem(KEY_CUSTOM);
  } catch {
    return [];
  }
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = null;
  }
  const entries: unknown[] = Array.isArray(parsed) ? parsed : [];
  const valid = entries.filter(isScheme);
  if (!Array.isArray(parsed) || valid.length !== entries.length) {
    try {
      localStorage.setItem(KEY_CUSTOM, JSON.stringify(valid));
    } catch {
      /* storage unavailable: the cleaned list is used for this session only */
    }
  }
  return valid;
}

export function cacheSchemeChoice(choice: string, custom: Scheme[]) {
  try {
    localStorage.setItem(KEY_CHOICE, choice);
    localStorage.setItem(KEY_CUSTOM, JSON.stringify(custom));
  } catch {
    /* storage unavailable: the hub setting still applies once it arrives */
  }
}

/** Resolve a choice to the scheme to paint; `auto`/unknown → the matching built-in for the theme. */
export function resolveScheme(choice: string, custom: Scheme[], themeDark: boolean): Scheme | null {
  if (choice === DEFAULT_SCHEME || !choice) return null; // tokens.css already provides the built-ins
  const found = [...BUILTINS, ...custom].find((s) => s.id === choice);
  if (found) return found;
  return themeDark ? MARSAD_DARK : MARSAD_LIGHT;
}

/** Is the OS (or the forced theme) dark right now? */
export function themeIsDark(theme: string | undefined): boolean {
  if (theme === "dark") return true;
  if (theme === "light") return false;
  try {
    return window.matchMedia("(prefers-color-scheme: dark)").matches;
  } catch {
    return true;
  }
}

/* ----------------------------------------------------------------- transcript width */

export type TranscriptWidth = "comfortable" | "wide" | "full";
export const DEFAULT_TRANSCRIPT_WIDTH: TranscriptWidth = "comfortable";
export const TRANSCRIPT_WIDTH_VALUES: Record<TranscriptWidth, string> = {
  comfortable: "888px",
  wide: "1200px",
  full: "none",
};
const KEY_TRANSCRIPT_WIDTH = "marsad.transcript.width";

export function parseTranscriptWidth(v: unknown): TranscriptWidth {
  if (v === "wide" || v === "full" || v === "comfortable") return v;
  return DEFAULT_TRANSCRIPT_WIDTH;
}

export function loadTranscriptWidth(): TranscriptWidth {
  try {
    return parseTranscriptWidth(localStorage.getItem(KEY_TRANSCRIPT_WIDTH));
  } catch {
    return DEFAULT_TRANSCRIPT_WIDTH;
  }
}

export function cacheTranscriptWidth(w: TranscriptWidth) {
  try {
    localStorage.setItem(KEY_TRANSCRIPT_WIDTH, w);
  } catch {
    /* storage unavailable: the hub setting still applies once it arrives */
  }
}

export function applyTranscriptWidth(w: TranscriptWidth) {
  const el = document.documentElement;
  el.style.setProperty("--transcript-max", TRANSCRIPT_WIDTH_VALUES[parseTranscriptWidth(w)]);
}
