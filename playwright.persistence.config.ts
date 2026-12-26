import { defineConfig } from "@playwright/test";
export default defineConfig({
  testDir: "./tests/browser",
  testMatch: [
    "canvas-detail.spec.ts",
    "persistence.spec.ts",
    "system-instruction.spec.ts",
    "report-updates.spec.ts",
    "meeting-focus.spec.ts",
  ],
  use: {
    baseURL: "http://localhost:3100",
    headless: true,
    launchOptions: {
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    },
  },
  workers: 1,
  reporter: "list",
});
