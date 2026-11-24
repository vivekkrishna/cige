import { defineConfig } from '@playwright/test';

import cige from './cige.config.ts';

export default defineConfig({
  testDir: 'tests',
  testMatch: '**/*.cige.spec.ts',
  // The cases share one shop's in-memory state, and each resets it first.
  workers: 1,
  timeout: 15_000,
  expect: { timeout: 2_000 },
  use: { baseURL: 'http://127.0.0.1:4173', actionTimeout: 2_000, trace: 'retain-on-failure' },
  webServer: { command: 'node server.mjs', url: 'http://127.0.0.1:4173/health', reuseExistingServer: false },
  // The CIGE reporter writes .e2e/cige/<id>.run-summary.json for each case.
  // With CIGE_OTEL=1, also export a span per test, with its test.case.intent.id, over OTLP/HTTP.
  reporter: [['list'], ['e2e-cige/playwright/reporter', cige], ...(process.env.CIGE_OTEL === '1' ? [['e2e-cige/playwright/otel', { suiteName: 'cige-playwright-example' }] as const] : [])],
});
