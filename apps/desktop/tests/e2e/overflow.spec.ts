import { expect, test, type Locator, type Page } from "@playwright/test";

// Side panels never scroll sideways: with long paths, names, versions and errors (`?long=1`)
// every card and list inside them fits its width. MARSAD_SHOTS=<dir> also writes screenshots.
const SHOTS = process.env.MARSAD_SHOTS;
const FX = "?live=0&latency=10&speed=0.3&long=1";
const S7 = "fxedcbbvaihv";
/** The resumed sessions of `?earlier=1`: its earlier messages all here, still arriving (with the gaps it ends with), and unavailable. */
const RESUMED = { complete: "fxsrqp2xe4tz", loading: "fx7655imjlu4", unavailable: "fxnmlkwbn2v7" };

async function go(page: Page, hash: string) {
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await page.goto(`/${FX}#${hash}`);
}

/** Elements under `root` (and `root` itself) whose content is wider than their box. */
async function overflowing(root: Locator) {
  return root.evaluate((el) => {
    const out: string[] = [];
    const all = [el, ...Array.from(el.querySelectorAll<HTMLElement>("*"))];
    for (const e of all) {
      const cs = getComputedStyle(e);
      if (cs.display === "inline" || cs.display === "none") continue;
      // A deliberate ellipsis (with the full value in a title) is fine.
      if (cs.textOverflow === "ellipsis" && cs.overflowX === "hidden") continue;
      // Scrollers of their own (code, terminals) are allowed to scroll inside, but not the panel.
      if (e !== el && (cs.overflowX === "auto" || cs.overflowX === "scroll")) continue;
      if (e.scrollWidth > e.clientWidth + 1) {
        out.push(`${e.tagName.toLowerCase()}.${String(e.className).replace(/\s+/g, ".")} ${e.scrollWidth}>${e.clientWidth} "${(e.textContent ?? "").slice(0, 60)}"`);
      }
    }
    // Anything that sticks out of the panel's right edge.
    const right = el.getBoundingClientRect().right;
    for (const e of all) {
      const r = e.getBoundingClientRect();
      if (r.width && r.right > right + 1 && getComputedStyle(e).position !== "fixed") {
        out.push(`${e.tagName.toLowerCase()}.${String(e.className).replace(/\s+/g, ".")} sticks out by ${Math.round(r.right - right)}px`);
      }
    }
    return out;
  });
}

async function noSideways(page: Page, root: Locator, name: string) {
  await expect(root).toBeVisible();
  // Let fonts and late layout settle (fixture responses arrive after first paint).
  await page.waitForTimeout(150);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/nit-${name}.png` });
  expect(await overflowing(root), name).toEqual([]);
}

for (const width of [1024, 1440]) {
  test.describe(`at ${width}px`, () => {
    test.use({ viewport: { width, height: 860 } });

    test("agent config side panel", async ({ page }) => {
      await go(page, "/config?driver=claude&host=x1");
      const panel = page.getByRole("complementary", { name: "Configuration layers" });
      await expect(panel.getByText(/some-long-skill-name\/SKILL\.md/)).toBeVisible();
      await noSideways(page, panel, `config-${width}`);
      const eff = page.getByRole("region", { name: "Effective configuration" });
      await expect(eff.getByText("some-long-skill-name", { exact: true })).toBeVisible();
      expect(await overflowing(eff), "effective table").toEqual([]);
    });

    test("session Config tab and right rail", async ({ page }) => {
      await go(page, `/session/x1/${S7}`);
      await noSideways(page, page.getByRole("complementary", { name: "Session details" }), `session-rail-${width}`);
      await page.getByRole("tab", { name: "Config" }).click();
      const tab = page.getByRole("tabpanel");
      await expect(tab.getByText("some-long-skill-name", { exact: true })).toBeVisible();
      await noSideways(page, tab, `session-config-${width}`);
    });

    test("hosts detail panel", async ({ page }) => {
      for (const h of ["hz", "win"]) {
        await go(page, `/hosts?h=${h}`);
        const panel = page.locator("aside.hd");
        await expect(panel.getByRole("heading").first()).toBeVisible();
        await noSideways(page, panel, `hosts-${h}-${width}`);
      }
    });

    test("workstream inspector", async ({ page }) => {
      await go(page, "/workstreams/ws-invoice");
      await expect(page.getByTestId("graph-canvas")).toBeVisible();
      await noSideways(page, page.locator("aside.insp"), `workstream-${width}`);
      // An agent on the host with the long name, branch and versions.
      await page.getByTestId("graph-canvas").getByText("pdf-renderer-worker").first().click();
      await noSideways(page, page.getByRole("complementary", { name: "Agent" }), `workstream-agent-${width}`);
    });

    test("a resumed conversation's transcript: the earlier part, its notices and the divider fit", async ({ page }) => {
      await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
      for (const [name, id] of Object.entries(RESUMED)) {
        await page.goto(`/${FX}&earlier=1#/session/x1/${id}`);
        const transcript = page.locator(".transcript");
        await expect(page.getByTestId("earlier-divider")).toBeVisible();
        if (name === "complete") {
          // The transcript is virtualized and opens following its end: the earlier conversation's rows (`data-part="earlier"`;
          // `earlier-part` is only the head above them) mount once the reader scrolls up to them. Scroll as a reader does — a
          // wheel gesture releases following; a scripted scrollTop is a programmatic jump and is pulled back to the end.
          const opening = transcript.locator('[data-part="earlier"]').getByText(/The invoice totals are off by a cent/).first();
          await transcript.hover();
          await expect(async () => {
            await page.mouse.wheel(0, -600);
            await expect(opening).toBeVisible({ timeout: 300 });
          }).toPass({ timeout: 15_000 });
        }
        if (name === "loading") await expect(page.getByTestId("earlier-joint")).toContainText("Loading the earlier conversation");
        if (name === "unavailable") await expect(page.getByTestId("earlier-joint")).toContainText("could not be found");
        await noSideways(page, transcript, `resumed-${name}-${width}`);
      }
    });

    test("new session dialog", async ({ page }) => {
      await go(page, "/inbox");
      await expect(page.getByRole("list", { name: "Sessions" }).getByText("pdf-renderer-worker")).toBeVisible();
      await page.keyboard.press("Control+n");
      const dlg = page.getByRole("dialog", { name: "New session" });
      await expect(dlg).toBeVisible();
      await noSideways(page, dlg, `newsession-${width}`);
    });
  });
}
