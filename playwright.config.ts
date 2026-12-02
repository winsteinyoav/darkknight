import { defineConfig } from "@playwright/test";

const PARSED_PW_WORKERS = Number(process.env.DK_PW_WORKERS);
const PW_WORKERS =
  Number.isFinite(PARSED_PW_WORKERS) && PARSED_PW_WORKERS > 0
    ? Math.floor(PARSED_PW_WORKERS)
    : 2;
const USE_NATIVE_GPU = process.env.DK_PW_GPU === "1";

const CHROME_ARGS = [
  "--no-sandbox",
  "--disable-gpu-sandbox",
  "--use-gl=angle",
  ...(USE_NATIVE_GPU
    ? []
    : ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"]),
  "--enable-webgl",
  "--ignore-gpu-blocklist",
];

export default defineConfig({
  testDir: "./tests/e2e",
  timeout: process.env.CI ? 45_000 : 30_000,
  expect: {
    timeout: 10_000,
  },
  fullyParallel: PW_WORKERS > 1,
  workers: PW_WORKERS,
  retries: 0,
  reporter: [["list"]],
  use: {
    baseURL: "http://127.0.0.1:1420",
    viewport: { width: 1440, height: 900 },
    headless: true,
    launchOptions: {
      ...(process.platform === "win32"
        ? { executablePath: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" }
        : {}),
      args: CHROME_ARGS,
    },
    trace: "retain-on-failure",
  },
  webServer: {
    command:
      process.platform === "win32"
        ? "npm.cmd run preview -- --host 127.0.0.1 --port 1420 --strictPort"
        : "npm run preview -- --host 127.0.0.1 --port 1420 --strictPort",
    url: "http://127.0.0.1:1420",
    reuseExistingServer: !process.env.CI,
    timeout: 30_000,
    stdout: "pipe",
    stderr: "pipe",
  },
});
