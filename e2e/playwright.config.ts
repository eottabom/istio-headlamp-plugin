import { defineConfig } from '@playwright/test';

// Runs against a Headlamp that is already up with the plugin and a cluster
// loaded: dev/e2e.sh starts one on the kind cluster from dev/kind-istio-ambient.sh.
// Each URL must end with a slash: the tests go to relative paths, and without
// it the last segment of a base URL (/headlamp) would be replaced.
const slash = (url: string) => (url.endsWith('/') ? url : `${url}/`);
const baseUrl = process.env.HEADLAMP_BASE_URL;
// Two clusters in one mesh (MULTICLUSTER=1 dev/dev.sh e2e): the @multicluster tests only,
// which need them, and no others, which need the sample mesh of one cluster.
const multicluster = process.env.MULTICLUSTER === '1';
// Headlamp 0.47 opens a welcome dialog on a browser's first visit, which hides the page
// behind it from getByRole. Every test is a first visit, so say it was seen.
const at = (url: string) => ({
  baseURL: slash(url),
  storageState: {
    cookies: [],
    origins: [
      {
        origin: new URL(url).origin,
        localStorage: [{ name: 'headlamp.welcome.clusterVisited', value: 'true' }],
      },
    ],
  },
});

export default defineConfig({
  testDir: './tests',
  // Not *.spec/*.test: the plugin's own `npm test` (vitest) collects those
  // anywhere in the repo, and would try to run these without a browser.
  testMatch: multicluster ? '**/multicluster.e2e.ts' : '**/*.e2e.ts',
  testIgnore: multicluster ? undefined : '**/multicluster.e2e.ts',
  timeout: 60_000,
  expect: { timeout: 20_000 },
  // One project's tests side by side too, or each shard of e2e.yml would run its own in a
  // row. Two at a time: each boots Headlamp, and more make a CI runner miss timeouts.
  // The two @multicluster tests still run in a row.
  fullyParallel: !multicluster,
  workers: 2,
  retries: process.env.CI ? 1 : 0,
  // A run this broken stops here and prints its errors, instead of waiting for the timeout
  // of every test until the job is cancelled. A test counts once its retry has failed.
  maxFailures: process.env.CI ? 5 : 0,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    viewport: { width: 1280, height: 800 },
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
  },
  projects: [
    { name: 'root', use: at(process.env.HEADLAMP_URL ?? 'http://localhost:4466') },
    // Headlamp served under -base-url, to catch links that drop the base path.
    ...(baseUrl ? [{ name: 'base-url', use: at(baseUrl) }] : []),
  ],
});
