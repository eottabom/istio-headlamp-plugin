import { expect, Page, test } from '@playwright/test';

/**
 * Checks against the two clusters of dev/kind-istio-multicluster.sh: one Istio mesh whose
 * cluster IDs, east and west, are not the kind names, each with a Prometheus of its own
 * and the client and echo of dev/sample-multicluster.yaml, which call across.
 *
 * What istio.e2e.ts tries on answers edited in the browser, here from what Istio reports.
 */

const EAST = process.env.HEADLAMP_CLUSTER ?? 'kind-istio-mc-1';
const WEST = process.env.HEADLAMP_CLUSTER_2 ?? 'kind-istio-mc-2';

const remote = (map: ReturnType<Page['locator']>) =>
  map.locator('.react-flow__node').filter({ hasText: 'Other cluster' });

test.describe('two clusters in one mesh', { tag: '@multicluster' }, () => {
  test('a map draws the other cluster by its Istio cluster ID, over mTLS', async ({ page }) => {
    test.setTimeout(150_000);
    await page.goto(`c/${EAST}/istio/traffic-map`);
    const map = page.locator('.istio-traffic-map');
    await expect(async () => {
      await page.reload();
      await expect(remote(map)).toBeVisible({ timeout: 10_000 });
    }).toPass({ timeout: 120_000 });
    await expect(remote(map)).toContainText('west');
    // The calls of west's client, reported by east's echo: mTLS across the clusters.
    await expect(remote(map).getByRole('img', { name: /(^|, )mTLS \S+%/ })).toBeVisible();

    // Its peer names it without a link: only one cluster is selected.
    await map.locator('.react-flow__node').filter({ hasText: 'mc' }).first().click();
    const mc = page.getByRole('complementary', { name: 'mc' });
    await expect(mc.getByText('Cluster west', { exact: true }).first()).toBeVisible();
    await expect(mc.getByRole('button', { name: 'Cluster west', exact: true })).toHaveCount(0);
  });

  test('with both selected, each remote node leads to the map of its cluster', async ({ page }) => {
    test.setTimeout(150_000);
    await page.goto(`c/${EAST}+${WEST}/istio/traffic-map`);
    const maps = page.locator('.istio-traffic-map');
    await expect(async () => {
      await page.reload();
      await expect(remote(maps.first())).toBeVisible({ timeout: 10_000 });
      await expect(remote(maps.last())).toBeVisible({ timeout: 10_000 });
    }).toPass({ timeout: 120_000 });
    await expect(remote(maps.first())).toContainText('west');
    await expect(remote(maps.last())).toContainText('east');

    // Each cluster's ID read from its own Prometheus names the other map.
    for (const [from, id, to] of [
      [maps.first(), 'west', WEST],
      [maps.last(), 'east', EAST],
    ] as const) {
      // By its left end: the panel of the last click covers the rest.
      await remote(from).click({ position: { x: 24, y: 24 } });
      const panel = page.getByRole('complementary', { name: id });
      await panel.getByRole('button', { name: to, exact: true }).click();
      await expect(page.getByRole('heading', { name: to, exact: true })).toBeInViewport();
    }
  });
});
