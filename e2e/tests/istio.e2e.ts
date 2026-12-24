import { expect, Locator, Page, test } from '@playwright/test';

/**
 * Checks against the sample mesh from dev/sample-istio-config.yaml: an ambient
 * `shop` namespace behind `shop-waypoint`, a sidecar `legacy` namespace, and
 * policies built to hit the L7 enforcement cases.
 *
 * These cover what unit tests cannot: that the plugin loads into a real
 * Headlamp, reads a real API server, and puts its sections on Headlamp's own
 * pages.
 */

const CLUSTER = process.env.HEADLAMP_CLUSTER ?? 'kind-istio-dev';
// Relative, so the path stays under a base URL such as /headlamp/.
const go = (page: Page, path: string) => page.goto(`c/${CLUSTER}${path}`);

/** The Istio section Headlamp's own detail pages get from the plugin. */
const istioSection = (page: Page) =>
  page
    .getByRole('heading', { name: 'Istio', exact: true })
    .locator('xpath=ancestor::*[.//table][1]');

test('the sidebar lists the Istio section', async ({ page }) => {
  await go(page, '/');
  const nav = page.getByRole('navigation');
  await nav.getByText('Istio', { exact: true }).click();
  await expect(nav.getByText('Mesh Overview', { exact: true })).toBeVisible();
  await expect(nav.getByText('Waypoints', { exact: true })).toBeVisible();
});

test('mesh overview reports ambient and sidecar namespaces', async ({ page }) => {
  await go(page, '/istio');
  await expect(page.getByRole('heading', { name: 'Istio mesh overview' })).toBeVisible();
  await expect(page.getByText('Ambient + sidecar')).toBeVisible();
  const enrolment = page.getByRole('row').filter({ hasText: 'shop-waypoint' }).first();
  await expect(enrolment).toContainText('Ambient');
});

test('VirtualService detail renders the spec without the editor', async ({ page }) => {
  await go(page, '/istio/virtualservices/shop/reviews');
  await expect(page.getByText('VirtualService: reviews')).toBeVisible();
  await expect(page.getByText(/HTTP routes/)).toBeVisible();
  await expect(page.getByText('Full spec')).toBeVisible();
  // The route table must use the match operator and show the share, not just raw weights.
  await expect(page.getByText('header x-env exact: "canary"')).toBeVisible();
  await expect(page.getByText('URI prefix: "/api/"')).toBeVisible();
  await expect(page.getByText('90% share (weight 90)')).toBeVisible();
  await expect(page.getByText('10% share (weight 10)')).toBeVisible();
});

test('DestinationRule detail renders traffic policy and subsets', async ({ page }) => {
  await go(page, '/istio/destinationrules/shop/reviews');
  await expect(page.getByRole('heading', { name: 'Traffic policy' })).toBeVisible();
  await expect(page.getByRole('heading', { name: /Subsets/ })).toBeVisible();
});

// The full spec leads with the tree and offers YAML behind the toggle, for
// reading the document as written and copying it back out.
test('Full spec shows the tree and switches to YAML', async ({ page }) => {
  await go(page, '/istio/virtualservices/shop/reviews');
  await expect(page.getByText('Full spec')).toBeVisible();
  await expect(page.getByText('[0] canary')).toBeVisible();

  await page.getByRole('button', { name: 'YAML' }).click();
  await expect(page.locator('pre').filter({ hasText: 'hosts:' }).first()).toContainText(
    'reviews.shop.svc.cluster.local'
  );

  await page.getByRole('button', { name: 'Tree' }).click();
  await expect(page.getByText('[0] canary')).toBeVisible();
});

// The mesh default lives in a ConfigMap, not in ProxyConfig resources, and the
// page was empty on clusters configured entirely through that ConfigMap.
test('Proxy Configs shows the mesh default and the overrides', async ({ page }) => {
  await go(page, '/istio/proxyconfigs');
  await expect(page.getByRole('heading', { name: 'Mesh default' })).toBeVisible();
  await expect(page.getByText('istiod.istio-system.svc:15012')).toBeVisible();
  await expect(page.getByText('istio-system/istio')).toBeVisible();

  await expect(page.getByRole('heading', { name: 'Overrides (ProxyConfig)' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'shop-proxy' })).toBeVisible();
});

test('an L7 policy whose Service has no waypoint is flagged as unenforced', async ({ page }) => {
  await go(page, '/istio/authorizationpolicies/shop/orders-l7-unenforced');
  await expect(page.getByText('This policy is not enforced for these Services')).toBeVisible();
});

// ztunnel drops a DENY rule's HTTP attributes, so one with nothing else blocks
// nothing. The page once said "ztunnel will deny" here (#37).
test('a selector DENY policy with only L7 rules is shown as blocking nothing', async ({ page }) => {
  await go(page, '/istio/authorizationpolicies/shop/block-legacy-paths');
  await expect(page.getByText('L7 — ztunnel blocks nothing')).toBeVisible();
  await expect(page.getByText('ztunnel enforces none of this DENY policy')).toBeVisible();
});

/** The "Enforcement layer" chip on an AuthorizationPolicy page. */
const enforcementChip = async (page: Page, path: string) => {
  await go(page, `/istio/authorizationpolicies/${path}`);
  // The header is a definition list: the chip is the term's next sibling.
  return page
    .getByText('Enforcement layer', { exact: true })
    .locator('xpath=following-sibling::*[1]');
};

// A selector policy is enforced by whatever carries its workloads: in a
// sidecar namespace that is the sidecars, even though the cluster runs ztunnel.
test('a selector policy in a sidecar namespace is left to the sidecars', async ({ page }) => {
  const chip = await enforcementChip(page, 'legacy/legacy-path-deny');
  await expect(chip).toContainText('L7 — enforced by sidecars');
  // Pods can pick their own data plane, so the page says what it judged from.
  await expect(page.getByText(/judged from the namespace labels/)).toBeVisible();
});

// Separate entries are OR'd: dropping the path-only one opens a gap rather
// than blocking more.
// Another rule may already cover the gap, so it is worded as possible.
test('a DENY path entry beside a port entry is shown as possibly missing parts', async ({
  page,
}) => {
  const chip = await enforcementChip(page, 'shop/deny-admin-or-port');
  await expect(chip).toContainText('L7 — ztunnel may miss parts');
  await expect(page.getByText('ztunnel may let parts of this DENY policy through')).toBeVisible();
});

test('a DENY entry mixing a port and a path is shown as possibly blocking more', async ({
  page,
}) => {
  const chip = await enforcementChip(page, 'shop/deny-admin-port');
  await expect(chip).toContainText('L7 — ztunnel may block more than written');
  await expect(page.getByText('ztunnel may block more than this DENY policy says')).toBeVisible();
});

// A rule with no conditions matches everything, so the dropped path changes
// nothing; it once read as letting parts through.
test('a DENY with a match-all rule is shown as blocking everything either way', async ({
  page,
}) => {
  const chip = await enforcementChip(page, 'shop/deny-all-and-admin');
  await expect(chip).toContainText('L7 — blocks all, at ztunnel too');
  await expect(page.getByText('This DENY policy blocks all traffic, at ztunnel too')).toBeVisible();
});

// Another ALLOW policy may still allow the traffic, so the page says what
// this policy does rather than that the traffic is denied.
test('an ALLOW policy with only L7 rules is shown as matching nothing at ztunnel', async ({
  page,
}) => {
  const chip = await enforcementChip(page, 'shop/allow-api-only');
  await expect(chip).toContainText('L7 — matches nothing at ztunnel');
  await expect(page.getByText('No rule of this ALLOW policy can match at ztunnel')).toBeVisible();
  // allRules means no rule can still match there, not that every rule has L7.
  await expect(page.getByText(/No rule here can still match at ztunnel/)).toBeVisible();
});

test('an AUDIT policy in an ambient namespace is shown as not enforced by ztunnel', async ({
  page,
}) => {
  const chip = await enforcementChip(page, 'shop/audit-from-legacy');
  await expect(chip).toContainText('AUDIT — not enforced by ztunnel');
});

// What ztunnel does with a dry-run policy depends on settings and versions the
// page cannot read, so it only says the annotation is set.
test('a dry-run policy is shown without a claimed effect', async ({ page }) => {
  const chip = await enforcementChip(page, 'shop/deny-admin-dry-run');
  await expect(chip).toContainText('dry run annotation set');
  await expect(page.getByText('This policy has the dry-run annotation')).toBeVisible();
});

// Remote IP blocks come from X-Forwarded-For, so ztunnel cannot match them.
test('remoteIpBlocks counts as L7 and blocks nothing at ztunnel', async ({ page }) => {
  await go(page, '/istio/authorizationpolicies');
  // The list shows 15 rows a page, and samples created in the same second have
  // no fixed order, so search for the row rather than expect it on page one.
  const main = page.getByRole('main');
  await main.getByRole('button', { name: 'Show/Hide search' }).click();
  await main.getByRole('textbox', { name: /search/i }).fill('deny-remote-ip');
  await expect(main.getByRole('row').filter({ hasText: 'allow-api-only' })).toHaveCount(0);
  const row = main.getByRole('row').filter({ hasText: 'deny-remote-ip' });
  await expect(row).toContainText('L7');
  const chip = await enforcementChip(page, 'shop/deny-remote-ip');
  await expect(chip).toContainText('L7 — ztunnel blocks nothing');
});

test('a policy in a namespace with both data plane labels says some pods may be ambient', async ({
  page,
}) => {
  const chip = await enforcementChip(page, 'e2e-dual-dataplane/mixed-path-deny');
  await expect(chip).toContainText('L7 — sidecars, pods may be ambient');
});

// Injection ignores the ambient label, so new pods in this namespace get a sidecar.
test('a namespace with both data plane labels reads as sidecar', async ({ page }) => {
  await go(page, '/namespaces/e2e-dual-dataplane');
  const section = istioSection(page);
  await section.scrollIntoViewIfNeeded();
  await expect(section.getByText('Sidecar', { exact: true })).toBeVisible();
  await expect(section.getByText(/dataplane-mode=ambient is ignored/)).toBeVisible();
});

// The chip once imported a router path that Headlamp does not expose to
// plugins, and the whole "Applies to" cell failed to render.
test('a targetRef chip opens the Service within Headlamp', async ({ page }) => {
  await go(page, '/istio/authorizationpolicies/shop/reviews-read-only');
  await page.evaluate(() => ((window as { spaMarker?: boolean }).spaMarker = true));
  await page.getByRole('link', { name: 'Service/reviews' }).click();
  await expect(page).toHaveURL(new RegExp(`/c/${CLUSTER}/services/shop/reviews$`));
  expect(await page.evaluate(() => (window as { spaMarker?: boolean }).spaMarker)).toBe(true);
});

// Sidecar and EnvoyFilter select with workloadSelector.labels; reading
// matchLabels missed it and showed the whole namespace.
test('an EnvoyFilter applies to the workloads its labels select', async ({ page }) => {
  await go(page, '/istio/envoyfilters/shop/add-response-header');
  // The Full spec tree shows the same label, so look inside the Applies to box.
  const appliesTo = page.getByText('Workloads in shop matching:').locator('xpath=..');
  await expect(appliesTo.getByText('app=reviews')).toBeVisible();
  await expect(page.getByText('All workloads in namespace')).toHaveCount(0);
});

test('a Sidecar applies to the workloads its labels select', async ({ page }) => {
  await go(page, '/istio/sidecars/shop/reviews-egress');
  const appliesTo = page.getByText('Workloads in shop matching:').locator('xpath=..');
  await expect(appliesTo.getByText('app=reviews')).toBeVisible();
});

test('a Sidecar without a selector applies to its whole namespace', async ({ page }) => {
  await go(page, '/istio/sidecars/legacy/restrict-egress');
  await expect(page.getByText('All workloads in namespace legacy')).toBeVisible();
});

// The kinds that keep selector.matchLabels read it through the same getter.
test('an AuthorizationPolicy applies to the workloads it selects', async ({ page }) => {
  await go(page, '/istio/authorizationpolicies/shop/block-legacy-paths');
  const appliesTo = page.getByText('Workloads in shop matching:').locator('xpath=..');
  await expect(appliesTo.getByText('app=reviews')).toBeVisible();
});

// Fields the rule cells once dropped: a source given only by service accounts,
// and a condition with both values and notValues. Read in the rules table, as
// the Full spec below repeats the values.
test('an AuthorizationPolicy rule shows service accounts and both condition lists', async ({
  page,
}) => {
  await go(page, '/istio/authorizationpolicies/e2e-dual-dataplane/e2e-authz-fields');
  const rules = page.getByRole('table');
  const sa = rules.getByText('service account', { exact: true }).locator('xpath=..');
  await expect(sa.getByText('shop/frontend')).toBeVisible();
  const notSa = rules.getByText('not service account', { exact: true }).locator('xpath=..');
  await expect(notSa.getByText('shop/legacy')).toBeVisible();
  const condition = rules.getByRole('cell', { name: /request\.headers\[x-env\]/ });
  await expect(condition.getByText('prod*', { exact: true })).toBeVisible();
  const not = condition.getByText('not', { exact: true }).locator('xpath=..');
  await expect(not.getByText('prod-canary', { exact: true })).toBeVisible();
  await expect(not.getByText('prod*', { exact: true })).toHaveCount(0);
});

// The kind cluster runs istiod 1.30.1, which reads trust domains for no proxy:
// measured there, a sidecar skips a rule with source.trustDomain as an
// "unknown attribute". The page says so, and neither claims that sidecars and
// waypoints read them nor asks for a waypoint.
test('an AuthorizationPolicy says what this istiod does with trust domains', async ({ page }) => {
  await go(page, '/istio/authorizationpolicies/e2e-dual-dataplane/e2e-trust-domain');
  await expect(page.getByText('No proxy enforces these trust domains')).toBeVisible();
  await expect(page.getByText(/istiod 1\.30\.1\S* reads trust domains for no proxy/)).toBeVisible();
  await expect(
    page.getByText(
      /drops every rule with a source\.trustDomain condition, so the policy allows less/
    )
  ).toBeVisible();
  await expect(page.getByText(/Sidecars and waypoints read them\./)).toHaveCount(0);
  await expect(page.getByText('ztunnel does not enforce these trust domains')).toHaveCount(0);
  await expect(page.getByText(/Not expressible/)).toHaveCount(0);
  const rules = page.getByRole('table');
  await expect(
    rules.getByText(/a rule with this key is dropped by Istio before 1\.30\.2/)
  ).toBeVisible();
});

test('a dry-run AuthorizationPolicy makes no trust domain claim', async ({ page }) => {
  await go(page, '/istio/authorizationpolicies/e2e-dual-dataplane/e2e-trust-domain-dry-run');
  await expect(page.getByText('This policy has the dry-run annotation')).toBeVisible();
  await expect(
    page.getByText(/(does not|cannot) enforce|No proxy enforces|[Tt]rust domain support/)
  ).toHaveCount(0);
});

test('a RequestAuthentication rule shows a cookie and what it passes upstream', async ({
  page,
}) => {
  await go(page, '/istio/requestauthentications/e2e-dual-dataplane/e2e-jwt-fields');
  const jwt = page.getByRole('table');
  await expect(jwt.getByText('cookie auth-token', { exact: true })).toBeVisible();
  await expect(jwt.getByText(/Authorization: Bearer/)).toHaveCount(0);
  await expect(jwt.getByText('original token', { exact: true })).toBeVisible();
  await expect(jwt.getByText('claim group in x-jwt-group', { exact: true })).toBeVisible();
  await expect(jwt.getByText('fetch timeout 10s', { exact: true })).toBeVisible();
  await expect(jwt.getByText('roles', { exact: true })).toBeVisible();
  // The second rule: its cookie keeps the token, and its inline keys take no timeout.
  await expect(jwt.getByText('token left in cookie session', { exact: true })).toBeVisible();
  await expect(jwt.getByText('(inline)', { exact: true })).toBeVisible();
  await expect(jwt.getByText('fetch timeout 3s')).toHaveCount(0);
});

test('a WasmPlugin applies to the workloads it selects', async ({ page }) => {
  await go(page, '/istio/wasmplugins/shop/rate-limit');
  const appliesTo = page.getByText('Workloads in shop matching:').locator('xpath=..');
  await expect(appliesTo.getByText('app=reviews')).toBeVisible();
});

test('a ServiceEntry shows its workload selector and no STATIC warning', async ({ page }) => {
  await go(page, '/istio/serviceentries/shop/billing-vms');
  const selector = page
    .getByText('Endpoints are discovered from in-mesh workloads matching these labels')
    .locator('xpath=..');
  await expect(selector.getByText('app=billing')).toBeVisible();
  await expect(page.getByText('This ServiceEntry may not do what you expect')).toHaveCount(0);
  // The endpoint list is empty because the selector supplies the backends.
  await expect(page.getByText('the backends are the workloads it selects')).toBeVisible();
  await expect(page.getByText('these endpoints are the only backends')).toHaveCount(0);
});

test('a STATIC ServiceEntry without endpoints or a selector is flagged', async ({ page }) => {
  await go(page, '/istio/serviceentries/shop/broken-static');
  await expect(page.getByText('This ServiceEntry may not do what you expect')).toBeVisible();
  await expect(page.getByText('these endpoints are the only backends')).toBeVisible();
});

// Policies in the mesh root namespace reach every namespace; a page that
// says "All workloads in namespace istio-system" understates them.
test('a selectorless PeerAuthentication in the root applies mesh-wide', async ({ page }) => {
  await go(page, '/istio/peerauthentications/istio-system/default');
  await expect(page.getByText('All applicable workloads across the mesh')).toBeVisible();
  await expect(page.getByText('All workloads in namespace')).toHaveCount(0);
});

test('a root AuthorizationPolicy selector matches every namespace', async ({ page }) => {
  await go(page, '/istio/authorizationpolicies/istio-system/e2e-root-selector');
  const appliesTo = page.getByText('Workloads in every namespace matching:').locator('xpath=..');
  await expect(appliesTo.getByText('app=e2e-none')).toBeVisible();
});

test('a root PeerAuthentication selector is shown as not in effect', async ({ page }) => {
  await go(page, '/istio/peerauthentications/istio-system/e2e-root-selector-pa');
  await expect(page.getByText('Not in effect: selector in the mesh root namespace')).toBeVisible();
});

// Istio keeps the oldest namespace-wide PeerAuthentication.
test('a newer duplicate PeerAuthentication is shown as not in effect', async ({ page }) => {
  await go(page, '/istio/peerauthentications/e2e-dual-dataplane/e2e-pa-b');
  await expect(page.getByText('Not in effect: Istio uses an older policy')).toBeVisible();
  await expect(
    page.getByText('Not in effect: Istio uses the older e2e-pa-a instead.')
  ).toBeVisible();
  // Its PERMISSIVE mode is configured, not applied.
  await expect(page.getByText('PERMISSIVE accepts plaintext')).toHaveCount(0);
});

test('the oldest PeerAuthentication names the duplicates it overrides', async ({ page }) => {
  await go(page, '/istio/peerauthentications/e2e-dual-dataplane/e2e-pa-a');
  await expect(page.getByText('Newer duplicates are ignored')).toBeVisible();
  await expect(page.getByText('Not in effect: Istio uses an older policy')).toHaveCount(0);
});

test('a Namespace page names ignored duplicate PeerAuthentications', async ({ page }) => {
  await go(page, '/namespaces/e2e-dual-dataplane');
  const section = istioSection(page);
  await section.scrollIntoViewIfNeeded();
  await expect(
    section.getByText('Ignored newer PeerAuthentications: e2e-dual-dataplane/e2e-pa-b')
  ).toBeVisible();
});

test("a Service page lists policies on its waypoint's GatewayClass", async ({ page }) => {
  await go(page, '/services/shop/reviews');
  const section = istioSection(page);
  await section.scrollIntoViewIfNeeded();
  await expect(section.getByRole('link', { name: 'istio-system/e2e-gatewayclass' })).toBeVisible();
  // The same target outside the mesh root reaches no waypoint.
  await expect(section).not.toContainText('e2e-gatewayclass-not-root');
});

test('the waypoints page lists the shop waypoint', async ({ page }) => {
  await go(page, '/istio/waypoints');
  await expect(page.getByRole('link', { name: 'shop-waypoint' }).first()).toBeVisible();
});

// istiod deploys a waypoint by its class's controller, whatever the class is called.
test('the waypoints page lists a waypoint of a custom GatewayClass', async ({ page }) => {
  await go(page, '/istio/waypoints');
  const row = page.getByRole('row').filter({ hasText: 'e2e-custom-waypoint/custom-waypoint' });
  await expect(row.getByText('e2e-custom-waypoint/catalog')).toBeVisible();
  await expect(row.getByText('service', { exact: true })).toBeVisible();
  // A root policy on the istio-waypoint class reaches every waypoint, whatever its class.
  await expect(
    row.getByText('istio-system/e2e-gatewayclass (DENY, via GatewayClass istio-waypoint)')
  ).toBeVisible();
});

test('a Service page takes a waypoint of a custom GatewayClass as in the path', async ({
  page,
}) => {
  await go(page, '/services/e2e-custom-waypoint/catalog');
  const section = istioSection(page);
  await section.scrollIntoViewIfNeeded();
  // Listed only once the waypoint is confirmed to serve the Service.
  await expect(section.getByRole('link', { name: 'istio-system/e2e-gatewayclass' })).toBeVisible();
  await expect(section.getByRole('link', { name: 'custom-waypoint' })).toBeVisible();
  await expect(section).not.toContainText('not in the path');
  await expect(section).not.toContainText('not run as a waypoint');
});

test("the waypoints page lists root policies on the waypoint's GatewayClass", async ({ page }) => {
  await go(page, '/istio/waypoints');
  const row = page.getByRole('row').filter({ hasText: 'shop/shop-waypoint' });
  await expect(
    row.getByText('istio-system/e2e-gatewayclass (DENY, via GatewayClass istio-waypoint)')
  ).toBeVisible();
  // The same target outside the mesh root attaches to no waypoint.
  await expect(row).not.toContainText('e2e-gatewayclass-not-root');
  await expect(row).not.toContainText('mesh root');
});

/** Namespaces allowed in this cluster's settings, as Headlamp keeps them, set before the page loads. */
const withClusterSettings = (page: Page, settings: object) =>
  page.addInitScript(
    ([key, value]) => localStorage.setItem(key, value),
    [`cluster_settings.${CLUSTER}`, JSON.stringify(settings)]
  );
const withAllowedNamespaces = (page: Page, namespaces: string[]) =>
  withClusterSettings(page, { allowedNamespaces: namespaces });

// Headlamp then lists only those namespaces. With the root and its istiod
// among them, nothing is missing, so the class policy stays attached.
test('the waypoints page keeps class policies when the root and its istiod are listed', async ({
  page,
}) => {
  await withAllowedNamespaces(page, ['shop', 'istio-system']);
  await go(page, '/istio/waypoints');
  const row = page.getByRole('row').filter({ hasText: 'shop/shop-waypoint' });
  // The policy cell needs only the waypoint's namespace and the root; the
  // enrolment cells need every namespace, so they say the settings limit them.
  const policies = row.getByRole('cell').last();
  await expect(
    policies.getByText('istio-system/e2e-gatewayclass (DENY, via GatewayClass istio-waypoint)')
  ).toBeVisible();
  await expect(policies).not.toContainText('may be incomplete');
  await expect(row.getByRole('cell').nth(2)).toContainText(
    'may be incomplete — cluster settings limit the namespaces listed'
  );
});

// The count is taken in istiod's namespace alone, not across the ones listed.
test('the Overview names the namespace it counts istiod in under the settings', async ({
  page,
}) => {
  await withAllowedNamespaces(page, ['shop', 'istio-system']);
  await go(page, '/istio');
  await expect(
    page.getByText(
      /^In istio-system: \d+ istiod deployments?.*; cluster settings limit the namespaces listed$/
    )
  ).toBeVisible();
});

// With istio-system left out, Headlamp drops it even from the lists that name
// it, and they answer in full: istiod and ztunnel go unread, not missing. A
// label selector limits them as a list does; one that matches nothing leaves
// Headlamp's helper with no namespace at all, as if nothing were limited.
for (const [how, settings, listsShop] of [
  ['a namespace list', { allowedNamespaces: ['shop'] }, true],
  ['a label selector', { allowedNamespacesSelector: 'kubernetes.io/metadata.name=shop' }, true],
  // Headlamp lists nothing then, and its helper returns no namespace, which
  // read as no limit at all.
  [
    'a label selector that matches nothing',
    { allowedNamespacesSelector: 'e2e-no-such=label' },
    false,
  ],
] as const) {
  test(`settings that hide istio-system by ${how} leave the mesh unconfirmed, not absent`, async ({
    page,
  }) => {
    await withClusterSettings(page, settings);
    await go(page, '/istio/waypoints');
    await expect(
      page.getByText(/Cannot determine whether ambient mode is installed/)
    ).toBeVisible();
    await expect(page.getByText(/cluster settings leave out/)).toBeVisible();
    await expect(page.getByText(/does not run ambient mode/)).toHaveCount(0);

    await go(page, '/istio');
    await expect(page.getByText('No running istiod among the namespaces listed')).toBeVisible();
    await expect(page.getByText(/No .*istiod.* Deployment found/)).toHaveCount(0);
    // Headlamp did resolve the selector: what it picked is listed.
    if (listsShop) {
      await expect(page.getByRole('row').filter({ hasText: /^shop/ }).first()).toBeVisible();
    }
  });
}

// A policy opened by URL in a namespace the settings leave out: its Service
// list is never sent, which is neither a missing target nor still loading.
test('a policy whose Services the settings hide is undetermined, not dangling', async ({
  page,
}) => {
  await withAllowedNamespaces(page, ['legacy', 'istio-system', 'kube-system']);
  const chip = await enforcementChip(page, 'shop/reviews-read-only');
  // The chip reads "cannot determine" while the mesh is still being read too,
  // so wait for the verdict's own reason first.
  await expect(
    page.getByText(/the Services or Namespaces this policy targets could not be read/)
  ).toBeVisible();
  await expect(chip).toContainText('cannot determine');
  await expect(chip).not.toContainText('target not found');
});

// The istio ConfigMap is in istio-system; with it left out, it was not read.
test('Proxy Configs does not call a ConfigMap the settings hide missing', async ({ page }) => {
  await withAllowedNamespaces(page, ['shop']);
  await go(page, '/istio/proxyconfigs');
  await expect(
    page.getByText(/Unknown — cluster settings limit the namespaces listed.*istio ConfigMap/)
  ).toBeVisible();
  await expect(page.getByText(/No istio ConfigMap was found/)).toHaveCount(0);
});

// Headlamp fetches each named namespace in one Promise.all, so one that does
// not exist fails the whole Namespace list: not readable, rather than empty.
test('an allowed namespace that does not exist leaves enrolment unknown', async ({ page }) => {
  await withAllowedNamespaces(page, ['shop', 'istio-system', 'e2e-no-such-namespace']);
  await go(page, '/istio');
  await expect(
    page
      .getByText(
        'Namespaces are not readable (the cluster settings name e2e-no-such-namespace, which does not exist), so enrolment is unknown'
      )
      .first()
  ).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(/None enrolled|No namespace is enrolled/)).toHaveCount(0);
});

test('a Service page shows the Istio config that applies to it', async ({ page }) => {
  await go(page, '/services/shop/reviews');
  const section = istioSection(page);
  await section.scrollIntoViewIfNeeded();
  await expect(section.getByRole('link', { name: 'shop/reviews' }).first()).toBeVisible();
  await expect(section.getByRole('link', { name: 'shop/reviews-read-only' })).toBeVisible();

  const waypoint = section.getByRole('link', { name: 'shop-waypoint' });
  await expect(waypoint).toBeVisible();
  await expect(section.getByText('via namespace label')).toBeVisible();
});

// The detail panel is narrow; a fixed-width label column once squeezed the
// waypoint name to a few characters per line.
test('the Service Istio section stays readable in the detail panel', async ({ page }) => {
  await go(page, '/services');
  await page.getByRole('link', { name: 'reviews', exact: true }).first().click();
  // Not the link of the same name in the list behind the panel, which takes two lines.
  const waypoint = istioSection(page).getByRole('link', { name: 'shop-waypoint' });
  await waypoint.scrollIntoViewIfNeeded();
  await expect(waypoint).toBeVisible();
  const box = await waypoint.boundingBox();
  expect(box!.height).toBeLessThan(30);
});

test('a Namespace page shows enrolment, waypoint and revision', async ({ page }) => {
  await go(page, '/namespaces/shop');
  const section = istioSection(page);
  await section.scrollIntoViewIfNeeded();
  await expect(section.getByText('Ambient', { exact: true })).toBeVisible();
  await expect(section.getByText('shop-waypoint')).toBeVisible();
  await expect(section.getByText('default (no istio.io/rev label)')).toBeVisible();
});

// dev/sample-istio-config-extra.yaml: an istiod that cannot be scheduled
// behind a team=payments injector, beside a working one for team=web.
test('a Namespace page says why an injector is down and to widen the one beside it', async ({
  page,
}) => {
  await go(page, '/namespaces/e2e-injector-open');
  const alert = page.getByRole('alert').filter({ hasText: 'istio-system/istiod-e2e-stopped' });
  await expect(alert).toContainText('which is not available (Unschedulable)');
  await expect(alert).toContainText('start without a sidecar');
  await expect(alert).toContainText(
    "widen the other injector's objectSelector (in e2e-injector-web) to those pods."
  );
});

test('a Namespace page says to widen before removing an injector that rejects pods', async ({
  page,
}) => {
  await go(page, '/namespaces/e2e-injector-closed');
  const alert = page.getByRole('alert').filter({ hasText: 'istio-system/istiod-e2e-stopped' });
  await expect(alert).toContainText(
    'new pods matching its object selector (team=payments) are rejected'
  );
  await expect(alert).toContainText(
    "widen the other injector's objectSelector (in e2e-injector-web) to those pods, then remove the stopped injector's webhook (in e2e-stopped-closed)."
  );
});

/** Plugin settings, as Headlamp keeps them in localStorage, set before the page loads. */
const withSettings = (page: Page, settings: object) =>
  page.addInitScript(
    s =>
      localStorage.setItem(
        'pluginConfigs',
        JSON.stringify({ '@eottabom/istio-headlamp-plugin': s })
      ),
    settings
  );

/**
 * Opens the Traffic Map, and again until it draws every one of `nodes`. The calls of
 * dev/sample-traffic.yaml reach Prometheus at different times and the map reads it once,
 * so name each node the test goes on to use, not one of them, and in `flows` the calls it
 * counts on between them, as `shop>web`. shop/loadgen calls orders, in shop, before web.
 */
const openMap = (
  page: Page,
  nodes: Locator[],
  { flows = [], clusters = CLUSTER }: { flows?: string[]; clusters?: string } = {}
) =>
  expect(async () => {
    await page.goto(`c/${clusters}/istio/traffic-map`);
    await Promise.all([
      ...nodes.map(n => expect(n).toBeVisible({ timeout: 15_000 })),
      // Attached, as a straight line has no width to be visible by.
      ...flows.map(f =>
        expect(page.locator(`.react-flow__edge[data-id^="${f}:"]`).first()).toBeAttached({
          timeout: 15_000,
        })
      ),
    ]);
  }).toPass({ timeout: 120_000 });

/** Waits until `read` gives the same answer three times in a row, and returns it. */
const settled = async (read: () => Promise<string>) => {
  let last: string | undefined;
  let same = 0;
  await expect
    .poll(async () => {
      const now = await read();
      same = now === last ? same + 1 : 0;
      last = now;
      return same;
    })
    .toBeGreaterThanOrEqual(2);
  return last!;
};

/**
 * Waits until the first map's view is still. A node selected moves it, and a click on
 * another node meanwhile can miss it.
 */
const stillView = (page: Page) => {
  const view = page.locator('.react-flow__viewport').first();
  return settled(() => view.evaluate(el => (el as HTMLElement).style.transform));
};

/**
 * Double-clicks a namespace at the point `ready` gives, once it has opened the map and made
 * it ready, and expects its workloads. The clicks are 200 ms apart, each on whatever is
 * there by then, and made from the page: from the test, those of a busy runner come more
 * than 400 ms apart, which the map does not take as a double-click. A busy page can be that
 * late too, and only then, with nothing opened, is it all done again.
 */
const openByDoubleClick = async (page: Page, ready: () => Promise<{ x: number; y: number }>) => {
  for (let tries = 0; tries < 3; tries++) {
    const took = await page.evaluate(async ({ x, y }) => {
      const click = () =>
        document
          .elementFromPoint(x, y)
          ?.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: x, clientY: y }));
      const start = Date.now();
      click();
      await new Promise(r => setTimeout(r, 200));
      click();
      return Date.now() - start;
    }, await ready());
    if (took < 400) break;
    // A namespace opened is in the URL, and kept: opened again, the map would show only it.
    const opened = page.waitForURL(/[?&]namespace=/, { timeout: 2_000 });
    if (await opened.then(() => true).catch(() => false)) break;
  }
  await expect(
    page
      .locator('.react-flow__node-traffic')
      .filter({ hasText: /^Workload/ })
      .first()
  ).toBeVisible();
};

// dev/traffic-addons.sh installs Istio's Prometheus addon, and dev.sh e2e waits for
// Istio metrics in it before the tests start. The page is still opened again until they
// show: a lookup that failed is not kept.
test("the Traffic Map finds Istio's Prometheus without a setting", async ({ page }) => {
  test.setTimeout(150_000);
  await openMap(page, [page.getByLabel(/istio-system\/prometheus:9090 \(found in the cluster\)/)]);
  await expect(page.getByText('shop', { exact: true }).first()).toBeVisible();
});

test('the Traffic Map says when the address set does not answer', async ({ page }) => {
  await withSettings(page, {
    prometheus: [{ clusters: [CLUSTER], address: 'istio-system/prometheus:9091' }],
  });
  await go(page, '/istio/traffic-map');
  await expect(page.getByText('Prometheus does not answer at this address.')).toBeVisible();
  await expect(
    page.getByText(/Tried: istio-system\/prometheus:9091 \(set in this plugin\)/)
  ).toBeVisible();
});

test('the Traffic Map says when the address set is not one', async ({ page }) => {
  await withSettings(page, {
    prometheus: [{ clusters: [CLUSTER], address: 'istio-system/prometheus' }],
  });
  await go(page, '/istio/traffic-map');
  await expect(
    page.getByText(/The address set for this cluster, istio-system\/prometheus, is not/)
  ).toBeVisible();
});

// dev/sample-traffic.yaml keeps shop/loadgen calling shop/orders and other peers.
test('the Traffic Map side panel shows a node, its peers and its last 24 h', async ({ page }) => {
  test.setTimeout(150_000);
  const node = (name: string) =>
    page.locator('.react-flow__node').filter({ hasText: name }).first();
  await openMap(page, [node('shop')], { flows: ['shop>web'] });

  await node('shop').click();
  const panel = page.getByRole('complementary', { name: 'shop' });
  await expect(panel.getByRole('heading', { name: 'Out' })).toBeVisible();
  await panel.getByRole('button', { name: 'Show its workloads' }).click();

  await expect(node('loadgen')).toBeVisible();
  await stillView(page);
  await node('loadgen').click();
  const loadgen = page.getByRole('complementary', { name: 'loadgen' });
  await expect(loadgen.getByRole('link', { name: 'shop/orders' })).toBeVisible();
  await expect(loadgen.getByRole('heading', { name: 'In' })).toBeVisible();
  await expect(loadgen.getByRole('heading', { name: 'Out' })).toBeVisible();
  await expect(loadgen.getByRole('img', { name: 'Out, last 24 h' })).toBeVisible();

  // Its card shows the panel's totals, and a ring of its bytes by security.
  const out = await loadgen
    .locator('dt', { hasText: /^Out$/ })
    .locator('xpath=following-sibling::dd[1]')
    .textContent();
  expect(out).toMatch(/\d/);
  await expect(node('loadgen')).toContainText(`Out ${out}`);
  await expect(node('loadgen').getByRole('img', { name: /% of the traffic shown$/ })).toBeVisible();
});

// The namespaces of dev/sample-traffic.yaml: shop calls web, nomesh and outside the
// mesh, and edge and nomesh call web.
test('the Traffic Map finds a node, brings out its flows and draws only them', async ({ page }) => {
  test.setTimeout(150_000);
  const cards = page.locator('.react-flow__node-traffic');
  const node = (name: string) => cards.filter({ hasText: new RegExp(`^Namespace${name}`) });
  await openMap(page, ['shop', 'web', 'nomesh', 'edge'].map(node), {
    flows: ['shop>web', 'shop>nomesh', 'nomesh>web', 'edge>web'],
  });
  await stillView(page);
  // Faded, a card is drawn see-through.
  const faded = (name: string) =>
    node(name).evaluate(el => Number(getComputedStyle(el).opacity) < 0.9);

  // Under the mouse, a node brings out its peers; shop is not one of edge's.
  await node('edge').hover();
  await expect.poll(() => faded('shop')).toBe(true);
  expect(await faded('web')).toBe(false);
  await page.mouse.move(5, 5);
  await expect.poll(() => faded('shop')).toBe(false);

  // Found, it is selected and shown with its peers.
  await page.getByRole('combobox', { name: 'Find a node' }).fill('nomesh');
  await page.getByRole('option', { name: 'nomesh', exact: true }).click();
  await expect(page.getByRole('complementary', { name: 'nomesh' })).toBeVisible();
  for (const name of ['nomesh', 'shop', 'web']) await expect(node(name)).toBeInViewport();
  expect(await faded('edge')).toBe(true);

  // Selection only draws it and its peers alone; a peer clicked goes on from there.
  const all = await cards.count();
  const only = page.getByRole('button', { name: 'Selection only' });
  await only.click();
  await expect(cards).toHaveCount(3);
  await expect(node('edge')).toHaveCount(0);
  await stillView(page);
  await node('web').click();
  await expect(node('edge')).toBeVisible();
  await expect(cards).toHaveCount(4);
  await expect(page.getByRole('button', { name: 'nomesh', exact: true })).toBeVisible();
  await only.click();
  await expect(cards).toHaveCount(all);
});

// A node selected is brought into view with its peers, which moved it from under the
// pointer before a second click could open it.
test("the Traffic Map opens a namespace on a double-click at a person's pace", async ({ page }) => {
  test.setTimeout(150_000);
  // Twenty more pairs of namespaces, calling as shop calls web: on a map this wide, a
  // selection is zoomed in on and moves away from the pointer.
  await page.route(
    url => url.pathname.endsWith('/proxy/api/v1/query'),
    async route => {
      const response = await route.fetch();
      const body = await response.json();
      const result = body.data?.result ?? [];
      for (const s of [...result]) {
        const m = s.metric ?? {};
        if (m.source_workload_namespace !== 'shop' || m.destination_workload_namespace !== 'web')
          continue;
        for (let i = 0; i < 20; i++) {
          const metric = {
            ...m,
            source_workload_namespace: `far-${i}`,
            destination_workload_namespace: `far-${i}-to`,
          };
          result.push({ ...s, metric });
        }
      }
      await route.fulfill({ response, json: body });
    }
  );
  const cards = page.locator('.react-flow__node-traffic');
  const spaces = cards.filter({ hasText: /^Namespace/ });
  const ours = spaces.filter({ hasNotText: /^Namespacefar-/ });
  const where = () =>
    ours.evaluateAll(els =>
      els.map(el => {
        const r = el.getBoundingClientRect();
        return { x: r.left, y: r.top + r.height / 2 };
      })
    );
  await openByDoubleClick(page, async () => {
    await openMap(page, [spaces.filter({ hasText: /^Namespacefar-0-to/ })]);
    // Measured once the map has been fitted to the page: until then the cards move.
    await settled(async () => JSON.stringify(await where()));
    // At the left edge of the leftmost namespace of the cluster, which has workloads to
    // open: the first click opens the side panel over the right of the map.
    const at = (await where()).sort((a, b) => a.x - b.x)[0];
    expect(at.x).toBeLessThan(600);
    return { x: at.x + 12, y: at.y };
  });
});

// Its Prometheus answers are edited so that shop/loadgen calls a hundred workloads of
// its own namespace, which are never folded: drawn in one row, wider than the map
// shows at its zoom floor.
test('the Traffic Map fits a selection with a hundred peers in view', async ({ page }) => {
  test.setTimeout(150_000);
  await page.route(
    url => url.pathname.endsWith('/proxy/api/v1/query'),
    async route => {
      const response = await route.fetch();
      const body = await response.json();
      const result = body.data?.result ?? [];
      for (const s of [...result]) {
        const m = s.metric ?? {};
        if (m.source_workload !== 'loadgen' || m.destination_workload !== 'orders') continue;
        for (let i = 0; i < 100; i++) {
          result.push({ ...s, metric: { ...m, destination_workload: `fan-${i}` } });
        }
      }
      await route.fulfill({ response, json: body });
    }
  );
  const node = (name: string) =>
    page.locator('.react-flow__node').filter({ hasText: name }).first();
  await openMap(page, [node('shop')], { flows: ['shop>web'] });
  await node('shop').click();
  await page
    .getByRole('complementary', { name: 'shop' })
    .getByRole('button', { name: 'Show its workloads' })
    .click();
  const fans = page.locator('.react-flow__node-traffic').filter({ hasText: /fan-\d+/ });
  await expect(fans).toHaveCount(100);

  // Picked from Find, it is brought into view with its peers.
  await page.getByRole('combobox', { name: 'Find a node' }).fill('loadgen');
  await page.getByRole('option', { name: 'shop/loadgen', exact: true }).click();
  const panel = page.getByRole('complementary', { name: 'loadgen' });
  await expect(panel).toBeVisible();
  const canvas = (await page.locator('.react-flow').boundingBox())!;
  // The panel's own box spans the window; what it draws starts at its children.
  const right = Math.min(
    ...(
      await panel
        .locator(':scope > *')
        .evaluateAll(els => els.map(el => el.getBoundingClientRect().left))
    ).filter(x => x > canvas.x + canvas.width / 4)
  );
  expect(right).toBeLessThan(canvas.x + canvas.width);
  await expect
    .poll(async () => {
      const boxes = await fans.evaluateAll(els => els.map(el => el.getBoundingClientRect()));
      return boxes.filter(
        b =>
          b.left < canvas.x ||
          b.right > right ||
          b.top < canvas.y ||
          b.bottom > canvas.y + canvas.height
      ).length;
    })
    .toBe(0);

  // Fitted below the map's zoom floor, by more than a step of Zoom in.
  const scale = () =>
    page
      .locator('.react-flow__viewport')
      .evaluate(el => new DOMMatrix(getComputedStyle(el).transform).a);
  await expect.poll(scale).toBeLessThan(0.1 / 1.2);

  // Cleared, the map's zoom floor is back: zoomed in a step, it is still at the floor.
  await page.getByRole('button', { name: 'Namespace shop' }).click();
  await expect(panel).toHaveCount(0);
  await page.getByRole('button', { name: 'Zoom in' }).click();
  await expect(page.getByRole('button', { name: 'Zoom out' })).toBeDisabled();
});

// The namespaces of dev/sample-traffic.yaml, as in the tests above.
test('the Traffic Map keeps the view where it is on a click', async ({ page }) => {
  test.setTimeout(150_000);
  const cards = page.locator('.react-flow__node-traffic');
  const node = (name: string) => cards.filter({ hasText: new RegExp(`^Namespace${name}`) });
  await openMap(page, ['shop', 'web', 'nomesh', 'edge'].map(node), {
    flows: ['shop>web', 'shop>nomesh', 'nomesh>web', 'edge>web'],
  });
  const view = page.locator('.react-flow__viewport');
  const at = () => view.evaluate(el => (el as HTMLElement).style.transform);
  let last = await settled(at);
  await page.getByRole('button', { name: 'Zoom in' }).click();
  await expect.poll(at).not.toBe(last);
  last = await settled(at);

  // Dragged under where the side panel opens.
  const canvas = (await page.locator('.react-flow').boundingBox())!;
  const b = (await node('nomesh').boundingBox())!;
  // From a bare spot of the map, which pans it.
  const from = await page.evaluate(({ x, y, width, height }) => {
    for (let j = 0.9; j > 0.3; j -= 0.05)
      for (let i = 0.1; i < 0.5; i += 0.05) {
        const p = { x: x + width * i, y: y + height * j };
        if (document.elementFromPoint(p.x, p.y)?.classList.contains('react-flow__pane')) return p;
      }
    throw new Error('no bare spot');
  }, canvas);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + canvas.x + canvas.width - 150 - (b.x + b.width / 2), from.y, {
    steps: 10,
  });
  await page.mouse.up();
  last = await settled(at);

  // Clicked, a node is not fitted to: the view moves no further than it takes to bring
  // the node clear of the side panel, at the zoom it has all the way.
  const zoom = () => view.evaluate(el => new DOMMatrix(getComputedStyle(el).transform).a);
  const zoomed = await zoom();
  // Watched from before the click until the view is still again, however long it takes.
  const zooms = await page.evaluateHandle(() => {
    const el = document.querySelector('.react-flow__viewport')!;
    const watch = { seen: [] as number[], on: true };
    const tick = () => {
      watch.seen.push(new DOMMatrix(getComputedStyle(el).transform).a);
      if (watch.on) requestAnimationFrame(tick);
    };
    tick();
    return watch;
  });
  await node('nomesh').click();
  const panel = page.getByRole('complementary', { name: 'nomesh' });
  await expect(panel).toBeVisible();
  await expect.poll(at).not.toBe(last);
  last = await settled(at);
  const seen = await zooms.evaluate(watch => {
    watch.on = false;
    return watch.seen;
  });
  for (const z of seen) expect(z).toBeCloseTo(zoomed, 6);
  // The panel's own box spans the window; what it draws starts at its children.
  const covered = Math.min(
    ...(
      await panel
        .locator(':scope > *')
        .evaluateAll(els => els.map(el => el.getBoundingClientRect().left))
    ).filter(x => x > canvas.x + canvas.width / 4)
  );
  const clicked = (await node('nomesh').boundingBox())!;
  expect(clicked.x + clicked.width).toBeLessThanOrEqual(covered);

  // A rate window changed keeps the selection, its panel and the view while the new
  // rates load.
  const updated = page.getByText(/^Updated /);
  const read = await updated.textContent();
  const closed = await page.evaluateHandle(() => {
    const panels = () => document.querySelectorAll('[role="complementary"]').length;
    const open = panels();
    const watch = { seen: false };
    new MutationObserver(() => {
      if (panels() < open) watch.seen = true;
    }).observe(document.body, { childList: true, subtree: true });
    return watch;
  });
  await page.getByRole('button', { name: 'Last 5m' }).click();
  await page.getByRole('menuitem', { name: 'Last 1h' }).click();
  await expect(updated).not.toHaveText(read!);
  await expect(panel).toBeVisible();
  expect(await settled(at)).toBe(last);
  expect(await closed.evaluate(watch => watch.seen)).toBe(false);
});

// With Selection only, the first click draws the node's peers alone: not before a
// second click could open it.
test('the Traffic Map opens a namespace on a double-click with Selection only', async ({
  page,
}) => {
  test.setTimeout(150_000);
  const cards = page.locator('.react-flow__node-traffic');
  const node = (name: string) => cards.filter({ hasText: new RegExp(`^Namespace${name}`) });
  await openByDoubleClick(page, async () => {
    await openMap(page, ['shop', 'web', 'edge'].map(node), { flows: ['edge>web'] });
    await page.getByRole('button', { name: 'Selection only' }).click();
    await node('edge').click();
    await expect(node('shop')).toHaveCount(0);
    await expect
      .poll(() => node('web').evaluate(el => el.getBoundingClientRect().left))
      .toBeGreaterThan(0);
    await settled(async () => JSON.stringify(await node('web').boundingBox()));
    const b = (await node('web').boundingBox())!;
    return { x: b.x + 12, y: b.y + b.height / 2 };
  });
});

// Its Prometheus answers are edited so that shop calls twelve more namespaces: more
// than Fold > 10 peers lets be drawn on their own.
test('the Traffic Map finds a node held by a fold node and draws it', async ({ page }) => {
  test.setTimeout(150_000);
  await page.route(
    url => url.pathname.endsWith('/proxy/api/v1/query'),
    async route => {
      const response = await route.fetch();
      const body = await response.json();
      const result = body.data?.result ?? [];
      const s = result.find(
        (r: { metric?: Record<string, string> }) =>
          r.metric?.source_workload_namespace === 'shop' &&
          r.metric?.destination_workload_namespace === 'web'
      );
      for (let i = 0; s && i < 12; i++) {
        result.push({
          ...s,
          metric: { ...s.metric, destination_workload_namespace: `called-${i}` },
        });
      }
      await route.fulfill({ response, json: body });
    }
  );
  const cards = page.locator('.react-flow__node-traffic');
  const node = (name: string) => cards.filter({ hasText: new RegExp(`^Namespace${name}`) });
  await openMap(page, [cards.filter({ hasText: /Folded/ }).first()]);
  await expect(node('called-3')).toHaveCount(0);

  const option = page.getByRole('option', { name: /^called-3/ });
  await page.getByRole('combobox', { name: 'Find a node' }).fill('called-3');
  await expect(option).toContainText('Folded: called by shop');
  await option.click();
  await expect(page.getByRole('complementary', { name: 'called-3' })).toBeVisible();
  await expect(node('called-3')).toBeInViewport();
});

// Its Prometheus answers are edited so that a namespace iso-a calls iso-b, and no other:
// with Selection only, either drawn selected draws the same two.
test('the Traffic Map fits a node picked from Find with Selection only', async ({ page }) => {
  test.setTimeout(150_000);
  await page.route(
    url => url.pathname.endsWith('/proxy/api/v1/query'),
    async route => {
      const response = await route.fetch();
      const body = await response.json();
      const result = body.data?.result ?? [];
      const s = result.find(
        (r: { metric?: Record<string, string> }) =>
          r.metric?.source_workload_namespace === 'shop' &&
          r.metric?.destination_workload_namespace === 'web'
      );
      if (s) {
        const metric = {
          ...s.metric,
          source_workload_namespace: 'iso-a',
          destination_workload_namespace: 'iso-b',
        };
        result.push({ ...s, metric });
      }
      await route.fulfill({ response, json: body });
    }
  );
  const cards = page.locator('.react-flow__node-traffic');
  const node = (name: string) => cards.filter({ hasText: new RegExp(`^Namespace${name}`) });
  await openMap(page, [node('iso-a'), node('shop')]);
  await page.getByRole('button', { name: 'Selection only' }).click();
  await node('iso-a').click();
  await expect(page.getByRole('complementary', { name: 'iso-a' })).toBeVisible();
  await expect(node('shop')).toHaveCount(0);
  await stillView(page);

  // Dragged away until iso-b is off the canvas.
  const canvas = (await page.locator('.react-flow').boundingBox())!;
  const inView = async () => {
    const b = (await node('iso-b').boundingBox())!;
    return b.y >= canvas.y && b.y + b.height <= canvas.y + canvas.height;
  };
  const x = canvas.x + canvas.width / 3;
  for (let i = 0; i < 3 && (await inView()); i++) {
    await page.mouse.move(x, canvas.y + canvas.height - 40);
    await page.mouse.down();
    await page.mouse.move(x, canvas.y + 120, { steps: 10 });
    await page.mouse.up();
  }
  expect(await inView()).toBe(false);

  // Picked from Find, it is brought back into view.
  await page.getByRole('combobox', { name: 'Find a node' }).fill('iso-b');
  await page.getByRole('option', { name: 'iso-b', exact: true }).click();
  await expect(page.getByRole('complementary', { name: 'iso-b' })).toBeVisible();
  await expect.poll(inView).toBe(true);
});

// kind runs one cluster: its Prometheus answers are edited so that the calls of the
// edge namespace into web come from a cluster `east` of the mesh, as a remote peer's
// would.
test('the Traffic Map draws a peer of another cluster apart, without its links', async ({
  page,
}) => {
  test.setTimeout(150_000);
  await page.route(
    url => url.pathname.endsWith('/proxy/api/v1/query'),
    async route => {
      const response = await route.fetch();
      const body = await response.json();
      for (const s of body.data?.result ?? []) {
        const m = s.metric ?? {};
        if (m.reporter === 'destination' && m.source_workload_namespace === 'edge') {
          m.source_cluster = 'east';
        }
      }
      await route.fulfill({ response, json: body });
    }
  );
  const node = (name: string) =>
    page.locator('.react-flow__node').filter({ hasText: name }).first();
  await openMap(page, [node('Other cluster'), node('web')]);
  await expect(node('Other cluster')).toContainText('east');

  await node('Other cluster').click();
  const remote = page.getByRole('complementary', { name: 'east' });
  await expect(remote.getByText('Workloads of another cluster of the mesh')).toBeVisible();

  // Its peers name it without a link: a workload here of the same name is another one.
  await stillView(page);
  await node('web').click();
  const web = page.getByRole('complementary', { name: 'web' });
  await expect(web.getByText('Cluster east', { exact: true })).toBeVisible();
  await expect(web.getByRole('link', { name: 'Cluster east' })).toHaveCount(0);
  await expect(web.getByRole('button', { name: 'Cluster east', exact: true })).toHaveCount(0);
});

// With both names of the kind cluster selected, the answers for `${CLUSTER}-b` are edited
// so that its Istio cluster is `east`, and those for `${CLUSTER}` so that the calls of the
// edge namespace into web come from `east`: the first map's remote node then leads to the
// second map.
test('the Traffic Map leads a remote node to the map of its cluster', async ({ page }) => {
  test.setTimeout(150_000);
  const other = `${CLUSTER}-b`;
  await page.route(
    url => url.pathname.endsWith('/proxy/api/v1/query'),
    async route => {
      const response = await route.fetch();
      const body = await response.json();
      const path = new URL(route.request().url()).pathname;
      for (const s of body.data?.result ?? []) {
        const m = s.metric ?? {};
        if (path.includes(`/clusters/${other}/`)) {
          for (const k of ['source_cluster', 'destination_cluster']) {
            if (m[k] === 'Kubernetes') m[k] = 'east';
          }
        } else if (m.reporter === 'destination' && m.source_workload_namespace === 'edge') {
          m.source_cluster = 'east';
        }
      }
      await route.fulfill({ response, json: body });
    }
  );
  const maps = page.locator('.istio-traffic-map');
  const remote = maps.first().locator('.react-flow__node').filter({ hasText: 'Other cluster' });
  await openMap(page, [remote], { clusters: `${CLUSTER}+${other}` });

  // Its peers name it with a link to that map. A click on the map closes the panel.
  await stillView(page);
  await maps.first().locator('.react-flow__node').filter({ hasText: 'web' }).first().click();
  const web = page.getByRole('complementary', { name: 'web' });
  await expect(web.getByRole('button', { name: 'Cluster east', exact: true })).toBeVisible();
  await maps
    .first()
    .locator('.react-flow__pane')
    .click({ position: { x: 8, y: 120 } });
  await expect(web).toHaveCount(0);

  // Below the first map, the second map is scrolled to, under the toolbar on top.
  const heading = page.getByRole('heading', { name: other, exact: true });
  await expect(heading).not.toBeInViewport();
  await remote.click();
  const panel = page.getByRole('complementary', { name: 'east' });
  const link = panel.getByRole('button', { name: other, exact: true });
  await link.click();
  await expect(heading).toBeInViewport();
  const bottom = async () => {
    const box = await page.getByRole('button', { name: 'Refresh' }).boundingBox();
    return box!.y + box!.height;
  };
  await expect
    .poll(async () => (await heading.boundingBox())!.y - (await bottom()))
    .toBeGreaterThanOrEqual(0);

  // Folded away, it is unfolded. Its title is named as the panel's link.
  await heading.getByRole('button').click({ position: { x: 24, y: 16 } });
  await expect(maps).toHaveCount(1);
  await link.click();
  await expect(maps).toHaveCount(2);
});

// dev.sh lists the cluster a second time as `${CLUSTER}-b`. With an address that does
// not answer set for that name only, only its map says so, and the other one draws.
test('the Traffic Map draws one map per selected cluster, from its own Prometheus', async ({
  page,
}) => {
  test.setTimeout(150_000);
  const other = `${CLUSTER}-b`;
  await withSettings(page, {
    prometheus: [{ clusters: [other], address: 'istio-system/prometheus:9091' }],
  });
  // No map has a remote node, so no cluster's Istio ID is asked for.
  let idReads = 0;
  page.on('request', r => {
    if (decodeURIComponent(r.url()).includes('group by (source_cluster)')) idReads++;
  });
  const map = page.locator('.istio-traffic-map');
  const shop = map.locator('.react-flow__node').filter({ hasText: 'shop' }).first();
  await openMap(page, [shop], { clusters: `${CLUSTER}+${other}` });
  expect(idReads).toBe(0);
  await expect(page.getByRole('heading', { name: CLUSTER, exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: other, exact: true })).toBeVisible();
  await expect(map).toHaveCount(1);
  await expect(page.getByText('Prometheus does not answer at this address.')).toHaveCount(1);

  // The panel's links open in the cluster of its map, the selection kept.
  await shop.click();
  const panel = page.getByRole('complementary', { name: 'shop' });
  await expect(panel.getByRole('link', { name: 'shop', exact: true })).toHaveAttribute(
    'href',
    new RegExp(`/c/${CLUSTER}\\+${other}/namespaces/shop$`)
  );

  // Its title folds the map away and closes its panel; the toolbar stays. Clicked on
  // the name, as the panel covers the right of the title.
  await page
    .getByRole('button', { name: CLUSTER, exact: true })
    .click({ position: { x: 24, y: 16 } });
  await expect(map).toHaveCount(0);
  await expect(panel).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Refresh' })).toBeVisible();
});

// Headlamp v0.46 checks a list's apiVersion on the first cluster alone, and listed
// nothing anywhere when that failed. The second name stands in for a cluster without
// Istio, listed first; it is the same cluster, so left alone its rows would repeat.
test('a list is not emptied by a selected cluster without Istio', async ({ page }) => {
  const other = `${CLUSTER}-b`;
  await page.route(`**/clusters/${other}/apis/networking.istio.io/**`, route =>
    route.fulfill({ status: 404, json: { kind: 'Status', code: 404, message: 'not found' } })
  );
  await page.goto(`c/${other}+${CLUSTER}/istio/destinationrules`);
  const row = page.getByRole('row').filter({ hasText: 'reviews.shop.svc.cluster.local' });
  await expect(row).toHaveCount(1);
  await expect(row.getByRole('cell', { name: CLUSTER, exact: true })).toBeVisible();
});

// `shop` uses shop-waypoint, so ztunnel sees its identity where shop-l4 asks who the client is.
test('an L4 policy on the client behind a waypoint says what it sees', async ({ page }) => {
  await go(page, '/istio/authorizationpolicies/shop/shop-l4');
  await expect(
    page.getByText("This rule sees the waypoint's identity, not the client's")
  ).toBeVisible();
  await expect(page.getByText('L4 — sees the waypoint, not the client')).toBeVisible();
});
