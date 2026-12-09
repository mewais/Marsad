import { test } from "@playwright/test";
import { FX, importOneDark, openSession, schemePicker } from "../shared/colourScheme";

// Screenshot generator for comparing the real app against the design mockups. NOT part of `pnpm test:e2e`.
// Run with `pnpm shots:schemes` and MARSAD_SHOTS_DIR set to an absolute output directory.
const OUT = process.env.MARSAD_SHOTS_DIR;

test.use({ viewport: { width: 1440, height: 900 } });

test.beforeAll(() => {
  if (!OUT) throw new Error("MARSAD_SHOTS_DIR must be set to the directory the screenshots are written to");
});

test("built-in schemes", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  // Marsad Dark (explicit) and Marsad Light, set as the device choice before boot.
  await page.goto(`/${FX}#/inbox`);
  await page.evaluate(() => localStorage.setItem("marsad.scheme", "marsad-dark"));
  await openSession(page);
  await page.screenshot({ path: `${OUT}/impl-2-marsad-dark.png` });

  // Scroll to the top of the transcript to show the markdown-rich part (the user's prompt card,
  // headings, inline code).
  await page.locator(".transcript").evaluate((el) => { el.scrollTop = 0; });
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${OUT}/impl-2b-marsad-dark-markdown.png` });

  await page.evaluate(() => localStorage.setItem("marsad.scheme", "marsad-light"));
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
  await openSession(page);
  await page.screenshot({ path: `${OUT}/impl-3-marsad-light.png` });
});

test("imported VS Code theme (One Dark Pro) through the real importer", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await importOneDark(page);
  await schemePicker(page, "One Dark Pro (imported)").waitFor({ state: "visible" });

  await openSession(page);
  await page.screenshot({ path: `${OUT}/impl-4-one-dark-vscode-import.png` });
});
