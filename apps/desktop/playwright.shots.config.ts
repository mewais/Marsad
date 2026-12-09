import { existsSync } from "node:fs";
import { defineConfig } from "@playwright/test";

// Screenshot generator config (`pnpm shots:schemes`). Separate from playwright.config.ts so the
// screenshot specs in tests/shots never run as part of `pnpm test:e2e`. Requires MARSAD_SHOTS_DIR.
const PORT = 4321;
const executablePath = process.env.PW_CHROMIUM || (existsSync("/opt/pw-browsers/chromium") ? "/opt/pw-browsers/chromium" : undefined);

export default defineConfig({
  testDir: "./tests/shots",
  use: {
    baseURL: `http://localhost:${PORT}`,
    launchOptions: executablePath ? { executablePath } : {},
  },
  webServer: {
    command: `pnpm exec vite preview --port ${PORT} --strictPort`,
    url: `http://localhost:${PORT}`,
    reuseExistingServer: !process.env.CI,
    timeout: 30_000,
  },
});
