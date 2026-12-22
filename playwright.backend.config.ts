import { defineConfig, devices } from '@playwright/test';

// UI against the REAL backend started natively by backend/scripts/dev-stack.sh (no Docker).
//   bash backend/scripts/dev-stack.sh up && WEB_URL=http://localhost:14174 API_URL=http://localhost:18080 npx playwright test -c playwright.backend.config.ts
const executablePath = process.env.CHROME_PATH || undefined;
export default defineConfig({
  testDir: 'tests/e2e-backend',
  timeout: 90_000,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list']],
  use: {
    baseURL: process.env.WEB_URL || 'http://localhost:14174',
    trace: 'retain-on-failure',
    viewport: { width: 1440, height: 900 },
    launchOptions: { executablePath, args: executablePath ? ['--no-sandbox'] : [] },
  },
  projects: [{ name: 'backend', use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 } } }],
});
