import { describe, expect, it } from 'vitest';
import {
  backendFailures,
  failedClusters,
  injectionCheck,
  injectorServiceNamespaces,
  InjectorState,
  injectorsWithBackends,
  namespaceInjectors,
  rejectedPods,
  selectorMatches,
  selectorText,
  stoppedInjectorEffect,
} from '../lib/injectionParse';
import {
  answered,
  defaultTag,
  expr,
  istiodDeployment,
  istiodService,
  istiodSlice,
  revisionWebhooks,
  unreadable,
  unrelated,
  withBackends,
  withDefaultTag,
  withoutDefaultTag,
  withStoppedRevision,
} from './injectorFixtures';

describe('selectorMatches', () => {
  it('matches everything when there is no selector', () => {
    expect(selectorMatches(undefined, {})).toBe(true);
    expect(selectorMatches({}, { a: 'b' })).toBe(true);
  });

  it('requires every matchLabels entry', () => {
    expect(selectorMatches({ matchLabels: { a: '1', b: '2' } }, { a: '1', b: '2' })).toBe(true);
    expect(selectorMatches({ matchLabels: { a: '1', b: '2' } }, { a: '1' })).toBe(false);
  });

  it.each([
    ['In', ['x'], { k: 'x' }, true],
    ['In', ['x'], { k: 'y' }, false],
    ['In', ['x'], {}, false],
    ['NotIn', ['x'], { k: 'y' }, true],
    ['NotIn', ['x'], {}, true],
    ['NotIn', ['x'], { k: 'x' }, false],
    ['Exists', undefined, { k: '' }, true],
    ['Exists', undefined, {}, false],
    ['DoesNotExist', undefined, {}, true],
    // An empty value is still a label.
    ['DoesNotExist', undefined, { k: '' }, false],
    ['Gt', ['1'], { k: '2' }, false],
  ])('%s %j against %j is %s', (operator, values, labels, expected) => {
    const selector = { matchExpressions: [expr('k', operator as string, values)] };
    expect(selectorMatches(selector, labels as Record<string, string>)).toBe(expected);
  });
});

describe('namespaceInjectors', () => {
  it('keeps the namespace webhooks and drops the per-pod and unrelated ones', () => {
    const injectors = namespaceInjectors([
      { cluster: 'kind', jsonData: defaultTag },
      { cluster: 'kind', jsonData: unrelated },
    ]);
    expect(injectors.map(i => i.webhook)).toEqual([
      'rev.namespace.sidecar-injector.istio.io',
      'namespace.sidecar-injector.istio.io',
    ]);
    expect(injectors[0]).toMatchObject({
      cluster: 'kind',
      configuration: 'istio-revision-tag-default',
    });
  });

  it('accepts the single webhook of older releases', () => {
    const legacy = {
      metadata: { name: 'istio-sidecar-injector' },
      webhooks: [{ name: 'sidecar-injector.istio.io' }],
    };
    expect(namespaceInjectors([{ jsonData: legacy }])).toHaveLength(1);
  });

  it('reads nothing from a missing list', () => {
    expect(namespaceInjectors(null)).toEqual([]);
  });
});

describe('injectionCheck', () => {
  it('leaves the labels alone until the webhooks have loaded', () => {
    expect(injectionCheck({ 'istio.io/rev': 'default' }, undefined, undefined)).toBe('unchecked');
    expect(
      injectionCheck({ 'istio.io/rev': 'default' }, undefined, { loading: true, injectors: [] })
    ).toBe('unchecked');
  });

  it('selects istio.io/rev=default and istio-injection=enabled through the default tag', () => {
    expect(injectionCheck({ 'istio.io/rev': 'default' }, undefined, withDefaultTag)).toBe(
      'selected'
    );
    expect(injectionCheck({ 'istio-injection': 'enabled' }, undefined, withDefaultTag)).toBe(
      'selected'
    );
  });

  it('selects nothing for a revision that has no webhook', () => {
    expect(injectionCheck({ 'istio.io/rev': 'canary' }, undefined, withDefaultTag)).toBe(
      'not-selected'
    );
  });

  // The case the default tag exists for: without it nothing injects
  // istio.io/rev=default, because the install's own webhooks are deactivated.
  it('selects nothing for istio.io/rev=default once the default tag is gone', () => {
    expect(injectionCheck({ 'istio.io/rev': 'default' }, undefined, withoutDefaultTag)).toBe(
      'not-selected'
    );
  });

  it('does not select istio.io/rev=default with an empty istio-injection label', () => {
    expect(
      injectionCheck(
        { 'istio.io/rev': 'default', 'istio-injection': '' },
        undefined,
        withDefaultTag
      )
    ).toBe('not-selected');
  });

  it('reports unverified when no Istio webhook could be read', () => {
    expect(injectionCheck({ 'istio.io/rev': 'default' }, undefined, unreadable)).toBe('unverified');
  });

  it('looks only at the webhooks of the namespace’s own cluster', () => {
    const state: InjectorState = {
      loading: false,
      injectors: namespaceInjectors([{ cluster: 'a', jsonData: defaultTag }]),
      unreadableClusters: ['c'],
    };
    expect(injectionCheck({ 'istio.io/rev': 'default' }, 'a', state)).toBe('selected');
    // Cluster b answered and has no Istio injector: nothing there injects.
    expect(injectionCheck({ 'istio.io/rev': 'default' }, 'b', state)).toBe('not-selected');
    // Cluster c's list failed.
    expect(injectionCheck({ 'istio.io/rev': 'default' }, 'c', state)).toBe('unverified');
  });

  // The last Istio injector was deleted and the list answered: the labelled
  // namespace gets no sidecar, which is what the warning is for.
  it('reads a list that answered with no Istio injector as not selected', () => {
    const state: InjectorState = {
      loading: false,
      injectors: namespaceInjectors([{ jsonData: unrelated }]),
    };
    expect(injectionCheck({ 'istio.io/rev': 'default' }, undefined, state)).toBe('not-selected');
  });
});

describe('failedClusters', () => {
  it('names the clusters whose list failed and ignores 404', () => {
    expect(
      failedClusters([
        { status: 403, cluster: 'a' },
        { status: 500, cluster: 'b' },
        { status: 404, cluster: 'c' },
        null,
        { status: 403, cluster: 'a' },
      ])
    ).toEqual({ clusters: ['a', 'b'], unattributed: false });
  });

  it('flags a failure that names no cluster', () => {
    expect(failedClusters([{ status: 403 }])).toEqual({ clusters: [], unattributed: true });
  });
});

describe('namespaceInjectors and the Service a webhook calls', () => {
  it('reads the objectSelector, the Service and the failure policy', () => {
    expect(namespaceInjectors([{ jsonData: revisionWebhooks('1-29') }])).toEqual([
      {
        cluster: undefined,
        configuration: 'istio-sidecar-injector-1-29',
        webhook: 'rev.namespace.sidecar-injector.istio.io',
        namespaceSelector: revisionWebhooks('1-29').webhooks[0].namespaceSelector,
        objectSelector: {
          matchExpressions: [expr('sidecar.istio.io/inject', 'NotIn', ['false'])],
        },
        service: { namespace: 'istio-system', name: 'istiod-1-29' },
        failurePolicy: 'Fail',
      },
    ]);
  });

  it('has no Service for a webhook called by URL', () => {
    const byUrl = revisionWebhooks('1-29');
    byUrl.webhooks[0].clientConfig = { url: 'https://istiod.example:15017/inject' } as any;
    expect(namespaceInjectors([{ jsonData: byUrl }])[0].service).toBeUndefined();
  });

  it('lists the namespaces the Services live in, once and sorted', () => {
    expect(
      injectorServiceNamespaces(
        namespaceInjectors([
          { jsonData: revisionWebhooks('1-29') },
          { jsonData: revisionWebhooks('1-30') },
          { jsonData: defaultTag },
        ])
      )
    ).toEqual(['istio-system']);
  });
});

describe('injectorsWithBackends', () => {
  const injectors = namespaceInjectors([{ jsonData: revisionWebhooks('1-29') }]);
  const serving = (services: any[] | null, deployments: any[] | null, slices: any[] | null = []) =>
    withBackends(injectors, services, deployments, slices)[0];

  it('is served while an istiod behind the Service runs', () => {
    expect(serving([istiodService('1-29')], [istiodDeployment('1-29', 2)]).serving).toBe('served');
  });

  it('is stopped when every istiod behind it is scaled to zero and no endpoint is left', () => {
    expect(
      serving([istiodService('1-29')], [istiodDeployment('1-29', 0)], [istiodSlice('1-29')])
    ).toMatchObject({
      serving: 'stopped',
      stoppedIstiods: ['istio-system/istiod-1-29'],
    });
  });

  // Its old Pods still answer until they are gone.
  it('is served while a scaled-down istiod still has Pods', () => {
    expect(
      serving([istiodService('1-29')], [istiodDeployment('1-29', 0, { podsLeft: 1 })]).serving
    ).toBe('served');
  });

  it('is served when another istiod matches the Service and runs', () => {
    const second = {
      ...istiodDeployment('1-29', 1),
      metadata: { name: 'istiod-1-29-b', namespace: 'istio-system' },
    };
    expect(serving([istiodService('1-29')], [istiodDeployment('1-29', 0), second]).serving).toBe(
      'served'
    );
  });

  // A Pod with the istiod labels but no Deployment, still behind the Service.
  it('is served when the Service still has a ready endpoint', () => {
    expect(
      serving([istiodService('1-29')], [istiodDeployment('1-29', 0)], [istiodSlice('1-29', [true])])
        .serving
    ).toBe('served');
  });

  it('is unknown when the Service has endpoints but none is ready', () => {
    expect(
      serving(
        [istiodService('1-29')],
        [istiodDeployment('1-29', 0)],
        [istiodSlice('1-29', [false])]
      ).serving
    ).toBe('unknown');
  });

  it('reads only the EndpointSlices of the webhook’s Service', () => {
    expect(
      serving([istiodService('1-29')], [istiodDeployment('1-29', 0)], [istiodSlice('1-30', [true])])
        .serving
    ).toBe('stopped');
  });

  it('is pending until each list it needs answers', () => {
    expect(serving(null, [istiodDeployment('1-29', 0)]).serving).toBe('pending');
    expect(serving([istiodService('1-29')], null).serving).toBe('pending');
    expect(serving([istiodService('1-29')], [istiodDeployment('1-29', 0)], null).serving).toBe(
      'pending'
    );
  });

  it('is unreadable when a list it needs failed for its namespace', () => {
    const failedHere = (list: 0 | 1 | 2) => {
      const lists = [
        answered([istiodService('1-29')]),
        answered([istiodDeployment('1-29', 0)]),
        answered([]),
      ];
      lists[list] = answered([], [{ namespace: 'istio-system' }]);
      return injectorsWithBackends(injectors, lists[0], lists[1], lists[2])[0].serving;
    };
    expect([failedHere(0), failedHere(1), failedHere(2)]).toEqual([
      'unreadable',
      'unreadable',
      'unreadable',
    ]);
  });

  // One namespace refusing the list leaves the others' answers standing.
  it('keeps its answer when a list failed only in another namespace or cluster', () => {
    const [injector] = injectorsWithBackends(
      namespaceInjectors([{ cluster: 'a', jsonData: revisionWebhooks('1-29') }]),
      answered([istiodService('1-29', 'a')], [{ cluster: 'a', namespace: 'istio-canary' }]),
      answered([istiodDeployment('1-29', 0, { cluster: 'a' })], [{ cluster: 'b' }]),
      answered([istiodSlice('1-29', [], { cluster: 'a' })])
    );
    expect(injector.serving).toBe('stopped');
  });

  it('is unreadable when a list failed without saying where', () => {
    const [injector] = injectorsWithBackends(
      injectors,
      answered([istiodService('1-29')]),
      answered([istiodDeployment('1-29', 0)], [{}]),
      answered([])
    );
    expect(injector.serving).toBe('unreadable');
  });

  // A remote cluster's istiod Service has no selector and endpoints set by hand.
  it('is unknown for a missing Service or one without a selector', () => {
    expect(serving([], [istiodDeployment('1-29', 0)]).serving).toBe('unknown');
    const noSelector = { ...istiodService('1-29'), jsonData: { spec: {} } };
    expect(serving([noSelector], [istiodDeployment('1-29', 0)]).serving).toBe('unknown');
  });

  it('is unknown when no Deployment matches the Service', () => {
    expect(serving([istiodService('1-29')], [istiodDeployment('1-30', 0)]).serving).toBe('unknown');
  });

  it('is unknown for a webhook called by URL', () => {
    const byUrl = revisionWebhooks('1-29');
    byUrl.webhooks[0].clientConfig = { url: 'https://istiod.example:15017/inject' } as any;
    const [injector] = withBackends(
      namespaceInjectors([{ jsonData: byUrl }]),
      [istiodService('1-29')],
      [istiodDeployment('1-29', 0)]
    );
    expect(injector.serving).toBe('unknown');
  });

  it('looks only at the Services, Deployments and endpoints of the webhook’s cluster', () => {
    const [injector] = withBackends(
      namespaceInjectors([{ cluster: 'a', jsonData: revisionWebhooks('1-29') }]),
      [istiodService('1-29', 'a'), istiodService('1-29', 'b')],
      [
        istiodDeployment('1-29', 0, { cluster: 'a' }),
        istiodDeployment('1-29', 1, { cluster: 'b' }),
      ],
      [istiodSlice('1-29', [], { cluster: 'a' }), istiodSlice('1-29', [true], { cluster: 'b' })]
    );
    expect(injector.serving).toBe('stopped');
  });

  // The chart's default Service selects `istio: pilot`; a revision's Pods are
  // `istio: istiod`, so a running canary does not serve the default webhook.
  it('does not count a revision’s istiod behind the default Service', () => {
    const defaultWebhook = {
      metadata: { name: 'istio-sidecar-injector' },
      webhooks: [
        {
          name: 'namespace.sidecar-injector.istio.io',
          clientConfig: { service: { name: 'istiod', namespace: 'istio-system' } },
          namespaceSelector: { matchExpressions: [expr('istio-injection', 'In', ['enabled'])] },
        },
      ],
    };
    const defaultService = {
      metadata: { name: 'istiod', namespace: 'istio-system' },
      jsonData: { spec: { selector: { app: 'istiod', istio: 'pilot' } } },
    };
    const defaultDeployment = {
      metadata: { name: 'istiod', namespace: 'istio-system' },
      jsonData: {
        spec: {
          replicas: 0,
          template: {
            metadata: { labels: { app: 'istiod', 'istio.io/rev': 'default', istio: 'pilot' } },
          },
        },
        status: { replicas: 0 },
      },
    };
    const [injector] = withBackends(
      namespaceInjectors([{ jsonData: defaultWebhook }]),
      [defaultService, istiodService('1-30')],
      [defaultDeployment, istiodDeployment('1-30', 1)],
      [istiodSlice('1-30', [true])]
    );
    // No failurePolicy set: the API defaults it to Fail.
    expect(injector).toMatchObject({ serving: 'stopped', stoppedIstiods: ['istio-system/istiod'] });
    expect(
      injectionCheck({ 'istio-injection': 'enabled' }, undefined, {
        loading: false,
        injectors: [injector],
      })
    ).toBe('stopped');
  });
});

describe('backendFailures', () => {
  it('keeps the cluster and namespace Headlamp tags each error with', () => {
    expect(
      backendFailures([
        null,
        { status: 403, cluster: 'a', namespace: 'istio-system' },
        { status: 500, cluster: 'b' },
        { status: 503 },
      ])
    ).toEqual([{ cluster: 'a', namespace: 'istio-system' }, { cluster: 'b' }, {}]);
  });
});

/** One revision's webhook, its istiod scaled to zero with no endpoint left. */
const stopped = (options: Parameters<typeof revisionWebhooks>[1] = {}, revision = '1-29') =>
  withBackends(
    namespaceInjectors([{ jsonData: revisionWebhooks(revision, options) }]),
    [istiodService(revision)],
    [istiodDeployment(revision, 0)]
  );
const state = (injectors: ReturnType<typeof stopped>): InjectorState => ({
  loading: false,
  injectors,
});

describe('injectionCheck with a stopped istiod behind the webhook', () => {
  it('reports a namespace selected by a revision scaled to zero as stopped', () => {
    expect(injectionCheck({ 'istio.io/rev': '1-29' }, undefined, withStoppedRevision)).toBe(
      'stopped'
    );
  });

  it('keeps a namespace of the running revision next to it selected', () => {
    expect(injectionCheck({ 'istio.io/rev': '1-30' }, undefined, withStoppedRevision)).toBe(
      'selected'
    );
  });

  it('reports a revision tag pointing at a stopped revision as stopped', () => {
    expect(
      injectionCheck(
        { 'istio.io/rev': 'prod' },
        undefined,
        state(stopped({ selects: 'prod', name: 'istio-revision-tag-prod' }))
      )
    ).toBe('stopped');
  });

  // The API server skips a failing webhook that ignores failures, so the
  // Pod is admitted, with nothing injecting it.
  it('reports a stopped webhook with failurePolicy Ignore as skipped', () => {
    expect(
      injectionCheck(
        { 'istio.io/rev': '1-29' },
        undefined,
        state(stopped({ failurePolicy: 'Ignore' }))
      )
    ).toBe('skipped');
  });

  it('keeps it selected when a running injector selects the namespace as well', () => {
    const running = withBackends(
      namespaceInjectors([{ jsonData: revisionWebhooks('1-30', { selects: '1-29' }) }]),
      [istiodService('1-30')],
      [istiodDeployment('1-30', 1)]
    );
    expect(
      injectionCheck(
        { 'istio.io/rev': '1-29' },
        undefined,
        state([...stopped({ failurePolicy: 'Ignore' }), ...running])
      )
    ).toBe('selected');
  });

  it('keeps the verdict while whether istiod runs is pending or unreadable', () => {
    const injectors = namespaceInjectors([{ jsonData: revisionWebhooks('1-29') }]);
    expect(
      injectionCheck(
        { 'istio.io/rev': '1-29' },
        undefined,
        state(withBackends(injectors, null, null))
      )
    ).toBe('selected');
    const refused = injectorsWithBackends(
      injectors,
      answered([], [{ namespace: 'istio-system' }]),
      answered([]),
      answered([])
    );
    expect(injectionCheck({ 'istio.io/rev': '1-29' }, undefined, state(refused))).toBe('selected');
  });
});

describe('stoppedInjectorEffect', () => {
  const ns = { 'istio.io/rev': '1-29' };

  it('rejects a Pod the stopped webhook is called for', () => {
    expect(stoppedInjectorEffect(ns, { app: 'web' }, undefined, state(stopped()))).toBe('rejected');
  });

  // The chart's objectSelector skips Pods labelled sidecar.istio.io/inject=false.
  it('leaves out a Pod the webhook’s objectSelector skips', () => {
    expect(
      stoppedInjectorEffect(ns, { 'sidecar.istio.io/inject': 'false' }, undefined, state(stopped()))
    ).toBeUndefined();
    const payments = stopped({ objectSelector: { matchLabels: { team: 'payments' } } });
    expect(stoppedInjectorEffect(ns, { app: 'web' }, undefined, state(payments))).toBeUndefined();
    expect(stoppedInjectorEffect(ns, { team: 'payments' }, undefined, state(payments))).toBe(
      'rejected'
    );
  });

  it('starts a Pod without a sidecar when the only webhook fails open', () => {
    expect(
      stoppedInjectorEffect(ns, {}, undefined, state(stopped({ failurePolicy: 'Ignore' })))
    ).toBe('uninjected');
  });

  it('says nothing while the injectors are loading or when none is stopped', () => {
    expect(
      stoppedInjectorEffect(ns, {}, undefined, { loading: true, injectors: [] })
    ).toBeUndefined();
    expect(
      stoppedInjectorEffect({ 'istio.io/rev': '1-30' }, {}, undefined, withStoppedRevision)
    ).toBeUndefined();
  });
});

describe('rejectedPods', () => {
  it('says every Pod but opted-out ones for the chart’s objectSelector', () => {
    expect(rejectedPods(stopped())).toBe('not-opted-out');
  });

  it('says every Pod without an objectSelector, or with an empty one', () => {
    const [injector] = stopped();
    expect(rejectedPods([{ ...injector, objectSelector: undefined }])).toBe('all');
    expect(rejectedPods([injector, { ...injector, objectSelector: {} }])).toBe('all');
  });

  it('writes out any other objectSelector', () => {
    expect(
      rejectedPods(
        stopped({
          objectSelector: {
            matchLabels: { team: 'payments' },
            matchExpressions: [expr('tier', 'In', ['web', 'api']), expr('canary', 'DoesNotExist')],
          },
        })
      )
    ).toBe('team=payments, tier in (web,api), !canary');
  });
});

describe('selectorText', () => {
  it('writes each operator as kubectl does', () => {
    expect(
      selectorText({
        matchExpressions: [
          expr('a', 'In', ['1']),
          expr('b', 'NotIn', ['2', '3']),
          expr('c', 'Exists'),
          expr('d', 'DoesNotExist'),
        ],
      })
    ).toBe('a in (1), b notin (2,3), c, !d');
  });
});
