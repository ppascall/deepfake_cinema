const path = require("node:path");
const { defineConfig } = require("@playwright/test");

const port = Number(process.env.E2E_PORT || 3317);
const projectRoot = path.resolve(__dirname, "..");

module.exports = defineConfig({
  testDir: ".",
  testMatch: "*.spec.ts",
  fullyParallel: false,
  workers: 1,
  timeout: 45_000,
  expect: { timeout: 10_000 },
  reporter: [["list"]],
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    browserName: "chromium",
    headless: true,
    permissions: ["camera"],
    launchOptions: {
      // Playwright's bundled Chromium cannot decode H.264; point this at a full Chrome/Chromium to play the movie.
      executablePath: process.env.E2E_BROWSER_PATH || undefined,
      args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required"],
    },
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
  },
  webServer: {
    command: `E2E_PORT=${port} node e2e/start-test-app.mjs`,
    cwd: projectRoot,
    url: `http://127.0.0.1:${port}`,
    reuseExistingServer: false,
    timeout: 600_000,
    gracefulShutdown: { signal: "SIGTERM", timeout: 5000 },
    stdout: "pipe",
    stderr: "pipe",
  },
});
