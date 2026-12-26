import { defineConfig } from "@playwright/test";
const port = Number(process.env.OKR_BROWSER_PORT || 3110);
const baseURL = `http://localhost:${port}`;
export default defineConfig({
  testDir: "./tests/browser",
  use: {
    baseURL,
    headless: true,
    launchOptions: {
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    },
    trace: "retain-on-failure",
  },
  workers: 1,
  webServer: {
    command: "node --import tsx tests/start.ts",
    url: `${baseURL}/api/health`,
    env: { OKR_BROWSER_PORT: String(port) },
    reuseExistingServer: false,
    timeout: 60000,
  },
  reporter: "list",
});
