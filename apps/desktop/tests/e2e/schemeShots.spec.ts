import { expect, test, type Page } from "@playwright/test";

// Captures the real app (vite preview + FixtureBackend) in both built-in schemes and one imported
// VS Code theme, into the design notes folder, to compare against Fable's mockups. Run with
//   pnpm build && pnpm exec playwright test schemeShots
const OUT = "/work/user/Marsad/.notes/design/transcript-themes";
const FX = "?live=0&latency=10&speed=0.3";
const S7 = "fxedcbbvaihv"; // migrate-auth-middleware on x1 (fixture id)

// One Dark Pro (the keys the importer reads), with comments + a trailing comma to exercise JSONC.
const ONE_DARK = `{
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

async function session(page: Page) {
  await page.goto(`/${FX}#/session/x1/${S7}`);
  await expect(page.getByRole("heading", { name: "migrate-auth-middleware" })).toBeVisible();
  await expect(page.getByText(/find every place that reads/)).toBeVisible();
}

test.use({ viewport: { width: 1440, height: 900 } });

test("built-in schemes", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  // Marsad Dark (explicit) and Marsad Light, set as the device choice before boot.
  await page.goto(`/${FX}#/inbox`);
  await page.evaluate(() => localStorage.setItem("marsad.scheme", "marsad-dark"));
  await session(page);
  await page.screenshot({ path: `${OUT}/impl-2-marsad-dark.png` });

  // Scroll to the top of the transcript to show the markdown-rich part (the user's prompt card,
  // headings, inline code).
  await page.locator(".transcript").evaluate((el) => { el.scrollTop = 0; });
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${OUT}/impl-2b-marsad-dark-markdown.png` });

  await page.evaluate(() => localStorage.setItem("marsad.scheme", "marsad-light"));
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
  await session(page);
  await page.screenshot({ path: `${OUT}/impl-3-marsad-light.png` });
});

test("imported VS Code theme (One Dark Pro) through the real importer", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await page.goto(`/${FX}#/settings?s=general`);
  // Plain browser (no Tauri shell): the import offers a paste box.
  await page.getByRole("button", { name: "Paste theme JSON…" }).click();
  await page.getByRole("textbox", { name: "Theme JSON" }).fill(ONE_DARK);
  await page.getByTestId("scheme-card").getByRole("button", { name: "Import", exact: true }).click();
  // The scheme picker now shows it selected.
  await expect(page.getByText(/One Dark Pro \(imported\)/)).toBeVisible();

  await session(page);
  await page.screenshot({ path: `${OUT}/impl-4-one-dark-vscode-import.png` });
});
