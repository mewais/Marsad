import { describe, expect, it, beforeEach } from "vitest";
import {
  applyScheme,
  BUILTINS,
  fromVsCode,
  importVsCodeTheme,
  isScheme,
  loadCustomSchemes,
  MARSAD_DARK,
  MARSAD_LIGHT,
  parseTheme,
  resolveScheme,
  schemeVars,
  stripJsonc,
  ThemeImportError,
} from "../../src/lib/scheme";

/* One Dark Pro, the keys the importer reads (from RECOMMENDATION.md / the published theme). */
const ONE_DARK = {
  name: "One Dark Pro",
  type: "dark",
  colors: {
    "editor.background": "#282c34",
    "editor.foreground": "#abb2bf",
    "sideBar.background": "#21252b",
    "list.hoverBackground": "#2c313a",
    "input.background": "#1d1f23",
    "panel.border": "#3e4452",
    "focusBorder": "#3e4452",
    "button.background": "#404754",
    "textLink.foreground": "#61afef",
    "textPreformat.foreground": "#d19a66",
    "terminal.ansiRed": "#e05561",
    "terminal.ansiGreen": "#8cc265",
    "terminal.ansiYellow": "#d18f52",
    "terminal.ansiBlue": "#4aa5f0",
    "terminal.ansiMagenta": "#c162de",
    "terminal.ansiCyan": "#42b3c2",
  },
  tokenColors: [
    { scope: "comment", settings: { foreground: "#7f848e", fontStyle: "italic" } },
    { scope: ["keyword", "storage"], settings: { foreground: "#c678dd" } },
    { scope: "string", settings: { foreground: "#98c379" } },
    { scope: "constant.numeric", settings: { foreground: "#d19a66" } },
    { scope: "entity.name.function", settings: { foreground: "#61afef" } },
    { scope: ["entity.name.type", "entity.name.class"], settings: { foreground: "#e5c07b" } },
    { scope: "variable", settings: { foreground: "#e06c75" } },
  ],
};

describe("stripJsonc", () => {
  it("drops line and block comments and trailing commas, keeping strings intact", () => {
    const text = `{
      // a line comment
      "a": "x", /* block */
      "b": "http://not-a-comment", // trailing
      "c": [1, 2,],
    }`;
    const obj = JSON.parse(stripJsonc(text));
    expect(obj).toEqual({ a: "x", b: "http://not-a-comment", c: [1, 2] });
  });

  it("leaves // and /* inside string values alone", () => {
    const obj = JSON.parse(stripJsonc('{ "u": "a//b", "v": "c/*d*/e" }'));
    expect(obj).toEqual({ u: "a//b", v: "c/*d*/e" });
  });

  it("keeps an escaped quote from ending a string early", () => {
    const obj = JSON.parse(stripJsonc('{ "k": "a\\"// still in string", "n": 1, }'));
    expect(obj).toEqual({ k: 'a"// still in string', n: 1 });
  });
});

describe("parseTheme", () => {
  it("parses JSONC and ignores include", () => {
    const t = parseTheme('{ "include": "./base.json", "name": "T", "type": "light", "colors": { "a": "#fff" } }', "t.json");
    expect(t.name).toBe("T");
    expect(t.type).toBe("light");
  });
  it("names the file when the text is not an object", () => {
    expect(() => parseTheme("[1,2,3]", "weird.json")).toThrow(ThemeImportError);
    expect(() => parseTheme("[1,2,3]", "weird.json")).toThrow(/weird\.json/);
  });
  it("names the file on invalid JSON", () => {
    expect(() => parseTheme("{ not json", "broken.json")).toThrow(/broken\.json/);
  });
});

describe("fromVsCode mapping", () => {
  const s = fromVsCode(ONE_DARK, "vscode:one-dark");

  it("maps surfaces, borders, link and inline code per the table", () => {
    expect(s.kind).toBe("dark");
    expect(s.win).toBe("#282c34"); // editor.background
    expect(s.panel).toBe("#21252b"); // sideBar.background
    expect(s.hover).toBe("#2c313a"); // list.hoverBackground
    expect(s.sunken).toBe("#1d1f23"); // input.background (no textCodeBlock.background)
    expect(s.line).toBe("#3e4452"); // panel.border
    expect(s.imported).toBe(true);
  });

  it("picks a coloured accent, not the grey focus ring", () => {
    // focusBorder and button.background are grey; textLink.foreground (#61afef) is the accent source.
    expect(s.accent.toLowerCase()).not.toBe("#3e4452");
    // blue-ish: the blue channel dominates the red
    const [r, b] = [1, 5].map((i) => parseInt(s.accent.slice(i, i + 2), 16));
    expect(b).toBeGreaterThan(r);
  });

  it("hue-locks status colours to the role band", () => {
    // ansiGreen is green → done; ansiRed → failed; ansiYellow → needs; ansiCyan → working.
    // (exact hex may be lifted for contrast, but the hue must survive)
    expect(s.done).toBeTruthy();
    expect(s.failed).toBeTruthy();
  });

  it("maps syntax from tokenColors", () => {
    // keyword came from #c678dd (purple); string from #98c379 (green). Lifted but present.
    expect(s.syn.keyword).toBeTruthy();
    expect(s.syn.string).toBeTruthy();
    expect(s.mdCode).toBeTruthy(); // textPreformat.foreground
  });
});

describe("fromVsCode fallbacks", () => {
  it("falls back when colours and tokens are missing", () => {
    const s = fromVsCode({ name: "Bare", type: "dark" }, "vscode:bare");
    expect(s.win).toBe("#1e1e1e");
    expect(s.panel).toBe("#1e1e1e"); // sideBar.background missing → win
    // status colours fall back to the built-in dark set
    expect(s.needs).toBe("#f2ae45");
    expect(s.failed).toBe("#f2695c");
    expect(s.done).toBe("#52c992");
    expect(s.working).toBe("#4cc0e4");
  });

  it("treats an unknown/absent type as dark and light as light", () => {
    expect(fromVsCode({ type: "light", colors: { "editor.background": "#fff" } }, "x").kind).toBe("light");
    expect(fromVsCode({ colors: {} }, "y").kind).toBe("dark");
  });

  it("ignores a grey terminal colour for a hue-locked status role", () => {
    // a grey ansiGreen (chroma < 50) must be rejected in favour of the fallback green
    const s = fromVsCode({ type: "dark", colors: { "editor.background": "#202020", "terminal.ansiGreen": "#777777" } }, "z");
    expect(s.done).toBe("#52c992");
  });
});

describe("importVsCodeTheme", () => {
  it("imports from JSONC text and marks it imported with a stable-ish id", () => {
    const s = importVsCodeTheme('{ "name": "My Theme", "type": "dark", /* c */ "colors": { "editor.background": "#101010", }, }', "my.json");
    expect(s.imported).toBe(true);
    expect(s.name).toContain("My Theme");
    expect(s.id.startsWith("vscode:my-theme:")).toBe(true);
  });
});

describe("scheme switching (applyScheme / schemeVars)", () => {
  beforeEach(() => {
    document.documentElement.removeAttribute("data-scheme");
    document.documentElement.removeAttribute("style");
  });

  it("built-in vars cover the key roles and differ dark vs light", () => {
    const d = schemeVars(MARSAD_DARK);
    const l = schemeVars(MARSAD_LIGHT);
    expect(d["--win"]).toBe("#10141a");
    expect(l["--win"]).toBe("#f6f7fa");
    expect(d["--md-link"]).toBe(MARSAD_DARK.accent);
    expect(d["--user-bg"]).not.toBe(l["--user-bg"]);
    expect(d["--syn-keyword"]).toBe(MARSAD_DARK.syn.keyword);
  });

  it("applies the scheme's variables and the colour-scheme kind onto :root", () => {
    const imported = fromVsCode(ONE_DARK, "vscode:one-dark");
    applyScheme(imported);
    const root = document.documentElement;
    expect(root.getAttribute("data-scheme")).toBe("dark");
    expect(root.style.getPropertyValue("--win")).toBe("#282c34");
    expect(root.style.getPropertyValue("--c-win")).toBe("#282c34");
    expect(root.style.getPropertyValue("--md-link")).toBe(imported.accent);
  });

  it("does NOT set the translucency layers (CSS owns them)", () => {
    applyScheme(MARSAD_DARK);
    for (const k of ["--paper", "--card", "--code-bg", "--code-head", "--glass"]) {
      expect(document.documentElement.style.getPropertyValue(k)).toBe("");
    }
  });

  it("switching to another scheme replaces the previous one; clearing removes overrides", () => {
    applyScheme(fromVsCode(ONE_DARK, "vscode:one-dark"));
    applyScheme(MARSAD_LIGHT);
    expect(document.documentElement.style.getPropertyValue("--win")).toBe("#f6f7fa");
    expect(document.documentElement.getAttribute("data-scheme")).toBe("light");
    applyScheme(null);
    expect(document.documentElement.style.getPropertyValue("--win")).toBe("");
    expect(document.documentElement.hasAttribute("data-scheme")).toBe(false);
  });
});

describe("clearing and colour-scheme", () => {
  beforeEach(() => {
    document.documentElement.removeAttribute("data-scheme");
    document.documentElement.removeAttribute("style");
  });

  it("clearing overrides also clears the colour-scheme the previous scheme set", () => {
    applyScheme(MARSAD_LIGHT);
    expect(document.documentElement.style.colorScheme).toBe("light");
    applyScheme(null);
    expect(document.documentElement.style.colorScheme).toBe("");
  });
});

describe("stored schemes are validated", () => {
  const KEY = "marsad.scheme.custom";
  beforeEach(() => {
    localStorage.clear();
    document.documentElement.removeAttribute("data-scheme");
    document.documentElement.removeAttribute("style");
  });

  it("accepts the importer's output and rejects a non-colour field", () => {
    const good = fromVsCode(ONE_DARK, "vscode:one-dark");
    expect(isScheme(good)).toBe(true);
    expect(isScheme({ ...good, fg: "red" })).toBe(false);
    expect(isScheme({ ...good, syn: { ...good.syn, keyword: "#1234g" } })).toBe(false);
    expect(isScheme({ ...good, kind: "sepia" })).toBe(false);
  });

  it("corrupted_stored_scheme_is_dropped", () => {
    const good = fromVsCode(ONE_DARK, "vscode:one-dark");
    const corrupted = { ...good, id: "vscode:broken", win: "#zzzzzz" };
    const missing = { id: "vscode:partial", name: "partial", kind: "dark" };
    localStorage.setItem(KEY, JSON.stringify([good, corrupted, missing, "not a scheme", null]));

    const loaded = loadCustomSchemes();
    expect(loaded.map((s) => s.id)).toEqual([good.id]);
    // the cleaned list is written back, so the corrupted entries do not return
    const saved = JSON.parse(localStorage.getItem(KEY) ?? "null");
    expect(saved).toEqual([good]);
  });

  it("an unreadable stored list loads as empty and is replaced by an empty list", () => {
    localStorage.setItem(KEY, "{not json");
    expect(loadCustomSchemes()).toEqual([]);
    expect(localStorage.getItem(KEY)).toBe("[]");
  });

  it("injected_css_value_is_rejected", () => {
    const good = fromVsCode(ONE_DARK, "vscode:one-dark");
    const injected = { ...good, id: "vscode:evil", win: "red; --evil: url(https://x.test/a)" };
    localStorage.setItem(KEY, JSON.stringify([injected]));
    expect(loadCustomSchemes()).toEqual([]);

    // Even a scheme object handed straight to applyScheme never writes an unvalidated colour.
    applyScheme(injected as unknown as typeof good);
    const root = document.documentElement;
    expect(root.style.getPropertyValue("--win")).toBe("");
    expect(root.style.getPropertyValue("--evil")).toBe("");
    expect(root.hasAttribute("data-scheme")).toBe(false);
  });
});

describe("resolveScheme", () => {
  it("auto returns null (tokens.css provides the built-ins)", () => {
    expect(resolveScheme("auto", [], true)).toBeNull();
    expect(resolveScheme("", [], false)).toBeNull();
  });
  it("resolves a built-in or imported id", () => {
    expect(resolveScheme("marsad-light", [], true)?.id).toBe("marsad-light");
    const custom = [fromVsCode(ONE_DARK, "vscode:one-dark")];
    expect(resolveScheme("vscode:one-dark", custom, true)?.name).toContain("One Dark");
  });
  it("an unknown id falls back to the theme's built-in", () => {
    expect(resolveScheme("gone", [], true)).toBe(MARSAD_DARK);
    expect(resolveScheme("gone", [], false)).toBe(MARSAD_LIGHT);
  });
  it("exposes exactly the two built-ins", () => {
    expect(BUILTINS.map((s) => s.id)).toEqual(["marsad-dark", "marsad-light"]);
  });
});

/* Idle and ended must read apart: idle is a steel-blue pill, ended is neutral grey. */
describe("idle and ended roles", () => {
  const BLUE_ACCENT = {
    name: "Blue Accent",
    type: "dark",
    colors: { "editor.background": "#1e2030", "textLink.foreground": "#3b82f6" },
  };

  /** Relative luminance contrast, as WCAG defines it. */
  const parse = (c: string): [number, number, number] => {
    const m = c.match(/^#([0-9a-f]{6})$/i);
    if (m) return [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16)) as [number, number, number];
    const r = c.match(/^rgb\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)/);
    if (!r) throw new Error("unparsed colour " + c);
    return [1, 2, 3].map((i) => Number(r[i])) as [number, number, number];
  };
  const lum = (c: [number, number, number]) => {
    const [r, g, b] = c.map((v) => {
      const x = v / 255;
      return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const ratio = (a: [number, number, number], b: [number, number, number]) => {
    const x = lum(a), y = lum(b);
    return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
  };
  /** The idle pill is `--idle-bg` (an alpha colour) laid over the window colour. */
  const pillOver = (bgVar: string, win: [number, number, number]) => {
    const m = bgVar.match(/\/\s*([\d.]+)\s*\)/);
    const a = m ? Number(m[1]) : 1;
    const top = parse(bgVar);
    return top.map((v, i) => v * a + win[i] * (1 - a)) as [number, number, number];
  };

  const cases: [string, Parameters<typeof schemeVars>[0]][] = [
    ["Marsad Dark", MARSAD_DARK],
    ["Marsad Light", MARSAD_LIGHT],
    ["One Dark", fromVsCode(ONE_DARK, "vscode:one-dark")],
    ["blue-accent import", fromVsCode(BLUE_ACCENT, "vscode:blue-accent")],
  ];

  it.each(cases)("--idle reaches 4.5:1 on its pill in %s, and is not the accent", (_name, s) => {
    const v = schemeVars(s);
    const win = parse(v["--win"]);
    const pill = pillOver(v["--idle-bg"], win);
    expect(ratio(parse(v["--idle"]), pill)).toBeGreaterThanOrEqual(4.5);
    expect(v["--idle"].toLowerCase()).not.toBe(v["--accent"].toLowerCase());
  });

  it.each(cases)("--ended reaches 4.5:1 on the window in %s", (_name, s) => {
    const v = schemeVars(s);
    expect(ratio(parse(v["--ended"]), parse(v["--win"]))).toBeGreaterThanOrEqual(4.5);
  });

  it("built-in idle colours agree with tokens.css (applyScheme and the stylesheet must match)", () => {
    expect(schemeVars(MARSAD_DARK)["--idle"]).toBe("#8fb3dc");
    expect(schemeVars(MARSAD_LIGHT)["--idle"]).toBe("#3d6289");
    expect(schemeVars(MARSAD_DARK)["--idle-bg"]).toBe("rgb(143 179 220 / 0.12)");
    expect(schemeVars(MARSAD_LIGHT)["--idle-bg"]).toBe("rgb(61 98 137 / 0.1)");
    expect(schemeVars(MARSAD_DARK)["--ended"]).toBe(MARSAD_DARK.fg3);
    expect(schemeVars(MARSAD_LIGHT)["--ended"]).toBe(MARSAD_LIGHT.fg3);
  });
});
