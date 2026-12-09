import { expect, type Page } from "@playwright/test";

// Shared by the e2e assertions (tests/e2e) and the screenshot generator (tests/shots): both drive the
// real app (vite preview + FixtureBackend) through the same steps.
export const FX = "?live=0&latency=10&speed=0.3";
const S7 = "fxedcbbvaihv"; // migrate-auth-middleware on x1 (fixture id)

// One Dark Pro (the keys the importer reads), with comments + a trailing comma to exercise JSONC.
export const ONE_DARK = `{
  // One Dark Pro — imported through Marsad's VS Code importer
  "name": "One Dark Pro",
  "type": "dark",
  "colors": {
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
  "tokenColors": [
    { "scope": "comment", "settings": { "foreground": "#7f848e", "fontStyle": "italic" } },
    { "scope": ["keyword", "storage"], "settings": { "foreground": "#c678dd" } },
    { "scope": "string", "settings": { "foreground": "#98c379" } },
    { "scope": "constant.numeric", "settings": { "foreground": "#d19a66" } },
    { "scope": "entity.name.function", "settings": { "foreground": "#61afef" } },
    { "scope": ["entity.name.type", "entity.name.class"], "settings": { "foreground": "#e5c07b" } },
    { "scope": "variable", "settings": { "foreground": "#e06c75" } },
  ],
}`;

/** Opens the migrate-auth-middleware session and waits until its transcript is rendered. */
export async function openSession(page: Page) {
  await page.goto(`/${FX}#/session/x1/${S7}`);
  await expect(page.getByRole("heading", { name: "migrate-auth-middleware" })).toBeVisible();
  await expect(page.getByText(/find every place that reads/)).toBeVisible();
}

/** Pastes ONE_DARK into the settings importer (plain browser: no Tauri file dialog) and imports it. */
export async function importOneDark(page: Page) {
  await page.goto(`/${FX}#/settings?s=general`);
  await page.getByRole("button", { name: "Paste theme JSON…" }).click();
  await page.getByRole("textbox", { name: "Theme JSON" }).fill(ONE_DARK);
  await page.getByTestId("scheme-card").getByRole("button", { name: "Import", exact: true }).click();
}

/**
 * The scheme picker's closed button. Its accessible name is "Colour scheme: <current scheme label>"
 * (src/ui/Select.tsx), so this targets the control itself rather than every node showing the label.
 */
export function schemePicker(page: Page, schemeLabel: string) {
  return page.getByRole("button", { name: `Colour scheme: ${schemeLabel}`, exact: true });
}
