import { describe, expect, it } from 'vitest';
import {
  backendFailures,
  backendListOf,
  failedClusters,
  groupSeparator,
  injectionCheck,
  injectorServiceNamespaces,
  InjectorState,
  injectorsUnconfirmed,
  injectorsWithBackends,
  istiodPodReasons,
  namespaceInjectors,
  podInjection,
  rejectedPods,
  selectorMatches,
  selectorText,
  sidecarEnrolment,
  stoppedGroupText,
  stoppedHow,
  stoppedIstiodGroups,
  stoppedIstiodsNoun,
  stoppedIstiodsText,
  stoppedRemedyParts,
  unavailableIstiodPods,
  withIstiodPodReasons,
} from '../lib/injectionParse';
import {
  answered,
  defaultTag,
  expr,
  ISTIOD_PORTS,
  istiodDeployment,
  istiodPod,
  istiodService,
  istiodSlice,
  namespacesByDefault,
  revisionWebhooks,
  unreadable,
  unrelated,
  withBackends,
  withDefaultTag,
  withNamespacesByDefault,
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
        service: { namespace: 'istio-system', name: 'istiod-1-29', port: 443 },
        failurePolicy: 'Fail',
      },
    ]);
  });

  it('calls port 443 when the webhook names none', () => {
    const noPort = revisionWebhooks('1-29');
    delete (noPort.webhooks[0].clientConfig.service as any).port;
    expect(namespaceInjectors([{ jsonData: noPort }])[0].service?.port).toBe(443);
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

  // A running istiod whose Pods keep crashing or cannot start still
  // counts as running; its Deployment's Available condition says it is not.
  describe('an istiod that runs but reports Available=False', () => {
    const crashing = istiodDeployment('1-29', 1, { available: false });

    it('is stopped when the Service has no ready endpoint, naming the reason', () => {
      for (const slices of [[istiodSlice('1-29', [false])], [istiodSlice('1-29')]]) {
        expect(serving([istiodService('1-29')], [crashing], slices)).toMatchObject({
          serving: 'stopped',
          stoppedIstiods: ['istio-system/istiod-1-29'],
          unavailableIstiods: [
            { istiod: 'istio-system/istiod-1-29', reason: 'MinimumReplicasUnavailable' },
          ],
        });
      }
    });

    // With more replicas than may be unavailable, one failing replica turns
    // the condition False while the others still answer.
    it('is served while another replica is ready', () => {
      expect(
        serving([istiodService('1-29')], [crashing], [istiodSlice('1-29', [false, true])]).serving
      ).toBe('served');
    });

    it('waits for the EndpointSlices before it is stopped', () => {
      expect(serving([istiodService('1-29')], [crashing], null).serving).toBe('pending');
    });

    // Before, a running istiod was served without them; now they decide.
    it('reads EndpointSlices that failed or have not answered for its cluster as such', () => {
      const [inCluster] = namespaceInjectors([
        { cluster: 'a', jsonData: revisionWebhooks('1-29') },
      ]);
      const judge = (slices: Parameters<typeof injectorsWithBackends>[3]) =>
        injectorsWithBackends(
          [inCluster],
          answered([istiodService('1-29', 'a')]),
          answered([{ ...crashing, cluster: 'a' }]),
          slices
        )[0].serving;
      expect(judge(answered([], [{ cluster: 'a', namespace: 'istio-system' }]))).toBe('unreadable');
      expect(judge({ items: [], failures: [], answeredClusters: ['b'] })).toBe('pending');
      expect(judge(answered([], [{ cluster: 'b' }]))).toBe('stopped');
    });

    // A deleted or evicted Pod still answers while it terminates, unless
    // the call goes to a ready endpoint only.
    it('is inconclusive while only a terminating endpoint still serves', () => {
      const slice = istiodSlice('1-29', [false]);
      (slice.jsonData.endpoints[0] as any).conditions = {
        ready: false,
        serving: true,
        terminating: true,
      };
      const judged = serving([istiodService('1-29')], [crashing], [slice]);
      expect(judged.serving).toBe('inconclusive');
      expect(injectorsUnconfirmed([judged])).toBe(true);
      const state: InjectorState = { loading: false, injectors: [judged] };
      expect(podInjection({ 'istio.io/rev': '1-29' }, {}, undefined, state)).toBe('unchecked');
      (slice.jsonData.endpoints[0] as any).conditions.serving = false;
      expect(serving([istiodService('1-29')], [crashing], [slice]).serving).toBe('stopped');
    });

    // Its Pods left answer for it until they are gone, so their readiness
    // decides; it is still the one scaled to zero.
    it('judges one scaled to zero by the Pods it has left', () => {
      const leaving = istiodDeployment('1-29', 0, { podsLeft: 1, available: false });
      const judged = serving([istiodService('1-29')], [leaving], [istiodSlice('1-29', [false])]);
      expect(judged).toMatchObject({
        serving: 'stopped',
        stoppedIstiods: ['istio-system/istiod-1-29'],
      });
      expect(judged.unavailableIstiods).toBeUndefined();
      (leaving.jsonData.status as any).readyReplicas = 1;
      expect(serving([istiodService('1-29')], [leaving], null).serving).toBe('served');
    });

    // With maxUnavailable as high as replicas the condition stays True with
    // no Pod available.
    it('counts one that reports no available Pod while the condition is True', () => {
      const none = istiodDeployment('1-29', 1, { available: true });
      (none.jsonData.status as any).readyReplicas = 0;
      expect(
        serving([istiodService('1-29')], [none], [istiodSlice('1-29', [false])])
      ).toMatchObject({
        serving: 'stopped',
        unavailableIstiods: [{ istiod: 'istio-system/istiod-1-29' }],
      });
    });

    it('is unknown when the Service has no port the webhook calls', () => {
      const service = istiodService('1-29');
      service.jsonData.spec.ports = [{ name: 'grpc-xds', port: 15010, targetPort: 15010 }] as any;
      expect(serving([service], [crashing], [istiodSlice('1-29')]).serving).toBe('unknown');
    });

    // An HPA scale-up or one restarting replica of several turns the
    // condition False while a ready Pod still answers: the verdict needs no
    // EndpointSlices, so it neither waits for them nor fails without them.
    it('is served while a Pod is ready, whatever the EndpointSlices say', () => {
      const scaling = istiodDeployment('1-29', 3, { available: false });
      (scaling.jsonData.status as any).readyReplicas = 2;
      expect(serving([istiodService('1-29')], [scaling], null).serving).toBe('served');
      expect(
        injectorsWithBackends(
          injectors,
          answered([istiodService('1-29')]),
          answered([scaling]),
          answered([], [{ namespace: 'istio-system' }])
        )[0].serving
      ).toBe('served');
    });

    // During a rolling update the old Pods keep the condition True.
    it('is served while the condition is True or not reported yet', () => {
      for (const deployment of [
        istiodDeployment('1-29', 1, { available: true }),
        istiodDeployment('1-29', 1),
      ]) {
        expect(
          serving([istiodService('1-29')], [deployment], [istiodSlice('1-29', [false])]).serving
        ).toBe('served');
      }
    });

    it('is served when another istiod behind the Service is available', () => {
      const second = {
        ...istiodDeployment('1-29', 1, { available: true }),
        metadata: { name: 'istiod-1-29-b', namespace: 'istio-system' },
      };
      expect(
        serving([istiodService('1-29')], [crashing, second], [istiodSlice('1-29', [false])]).serving
      ).toBe('served');
    });

    it('names one scaled to zero and one not available apart', () => {
      const scaled = {
        ...istiodDeployment('1-29', 0),
        metadata: { name: 'istiod-1-29-b', namespace: 'istio-system' },
      };
      expect(
        serving([istiodService('1-29')], [crashing, scaled], [istiodSlice('1-29', [false])])
      ).toMatchObject({
        serving: 'stopped',
        stoppedIstiods: ['istio-system/istiod-1-29', 'istio-system/istiod-1-29-b'],
        unavailableIstiods: [
          { istiod: 'istio-system/istiod-1-29', reason: 'MinimumReplicasUnavailable' },
        ],
      });
    });

    it('rejects new pods like a stopped one when it fails closed', () => {
      const [injector] = withBackends(
        injectors,
        [istiodService('1-29')],
        [crashing],
        [istiodSlice('1-29', [false])]
      );
      expect(
        injectionCheck({ 'istio.io/rev': '1-29' }, undefined, {
          loading: false,
          injectors: [injector],
        })
      ).toBe('stopped');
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

  // A slice carries the Service ports its endpoints serve; the webhook calls one.
  it('counts only endpoints for the Service port the webhook calls', () => {
    const metricsOnly = istiodSlice('1-29', [true], { ports: ['http-monitoring'] });
    expect(
      serving([istiodService('1-29')], [istiodDeployment('1-29', 0)], [metricsOnly]).serving
    ).toBe('stopped');
    const webhookToo = istiodSlice('1-29', [true], { ports: ['https-webhook'] });
    expect(
      serving([istiodService('1-29')], [istiodDeployment('1-29', 0)], [metricsOnly, webhookToo])
        .serving
    ).toBe('served');
  });

  it('matches a lone unnamed Service port and a port other than 443', () => {
    const webhook = revisionWebhooks('1-29');
    webhook.webhooks[0].clientConfig.service.port = 8443;
    const service = istiodService('1-29');
    service.jsonData.spec.ports = [{ port: 8443, targetPort: 15017 }] as any;
    const slice = istiodSlice('1-29', [true], { ports: [] });
    slice.jsonData.ports = [{ name: '', port: 15017, protocol: 'TCP' }];
    const [injector] = withBackends(
      namespaceInjectors([{ jsonData: webhook }]),
      [service],
      [istiodDeployment('1-29', 0)],
      [slice]
    );
    expect(injector.service).toEqual({
      namespace: 'istio-system',
      name: 'istiod-1-29',
      port: 8443,
    });
    expect(injector.serving).toBe('served');
  });

  it('is unknown when the Service has no port the webhook calls', () => {
    const service = istiodService('1-29');
    service.jsonData.spec.ports = ISTIOD_PORTS.filter(p => p.port !== 443);
    expect(serving([service], [istiodDeployment('1-29', 0)]).serving).toBe('unknown');
    // Not even an available istiod answers a port its Service lacks.
    expect(serving([service], [istiodDeployment('1-29', 2)]).serving).toBe('unknown');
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

  // Headlamp hands over one cluster's items while another is on its way.
  it('is pending until the list answers for the injector’s own cluster', () => {
    const injectors = namespaceInjectors([
      { cluster: 'a', jsonData: revisionWebhooks('1-29') },
      { cluster: 'b', jsonData: revisionWebhooks('1-29') },
    ]);
    const onlyA = (items: any[]) => ({ ...answered(items), answeredClusters: ['a'] });
    const [a, b] = injectorsWithBackends(
      injectors,
      onlyA([istiodService('1-29', 'a')]),
      onlyA([istiodDeployment('1-29', 0, { cluster: 'a' })]),
      onlyA([istiodSlice('1-29', [], { cluster: 'a' })])
    );
    expect([a.serving, b.serving]).toEqual(['stopped', 'pending']);
    // A cluster that failed is unreadable, not pending.
    const [, failedB] = injectorsWithBackends(
      injectors,
      { ...answered([istiodService('1-29', 'a')], [{ cluster: 'b' }]), answeredClusters: ['a'] },
      onlyA([]),
      onlyA([])
    );
    expect(failedB.serving).toBe('unreadable');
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
      jsonData: { spec: { selector: { app: 'istiod', istio: 'pilot' }, ports: ISTIOD_PORTS } },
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

describe('podInjection', () => {
  const ns = { 'istio.io/rev': '1-29' };

  it('rejects a Pod the stopped webhook is called for', () => {
    expect(podInjection(ns, { app: 'web' }, undefined, state(stopped()))).toBe('rejected');
  });

  // The chart's objectSelector skips Pods labelled sidecar.istio.io/inject=false.
  it('says no webhook is called for a Pod its objectSelector skips', () => {
    expect(
      podInjection(ns, { 'sidecar.istio.io/inject': 'false' }, undefined, state(stopped()))
    ).toBe('not-called');
    const payments = stopped({ objectSelector: { matchLabels: { team: 'payments' } } });
    expect(podInjection(ns, { team: 'web' }, undefined, state(payments))).toBe('not-called');
    expect(podInjection(ns, { team: 'payments' }, undefined, state(payments))).toBe('rejected');
  });

  it('starts a Pod without a sidecar when the only webhook fails open', () => {
    expect(podInjection(ns, {}, undefined, state(stopped({ failurePolicy: 'Ignore' })))).toBe(
      'uninjected'
    );
  });

  it('says nothing when a webhook that works is called for the Pod', () => {
    expect(podInjection({ 'istio.io/rev': '1-30' }, {}, undefined, withStoppedRevision)).toBe(
      undefined
    );
    const running = withBackends(
      namespaceInjectors([{ jsonData: revisionWebhooks('1-30', { selects: '1-29' }) }]),
      [istiodService('1-30')],
      [istiodDeployment('1-30', 1)]
    );
    expect(
      podInjection(ns, {}, undefined, state([...stopped({ failurePolicy: 'Ignore' }), ...running]))
    ).toBeUndefined();
    // Not judged at all, as before the backend lists existed.
    expect(
      podInjection(ns, {}, undefined, {
        loading: false,
        injectors: namespaceInjectors([{ jsonData: revisionWebhooks('1-29') }]),
      })
    ).toBeUndefined();
  });

  it('is unchecked when the istiod behind a webhook called for it could not be read', () => {
    const injectors = namespaceInjectors([{ jsonData: revisionWebhooks('1-29') }]);
    const refused = injectorsWithBackends(
      injectors,
      answered([], [{ namespace: 'istio-system' }]),
      answered([]),
      answered([])
    );
    expect(podInjection(ns, {}, undefined, state(refused))).toBe('unchecked');
    // Still being checked is not a failure: the selectors' verdict holds.
    expect(
      podInjection(ns, {}, undefined, state(withBackends(injectors, null, null)))
    ).toBeUndefined();
    // Failing open, it cannot reject, and a running one injects anyway.
    const running = withBackends(
      namespaceInjectors([{ jsonData: revisionWebhooks('1-30', { selects: '1-29' }) }]),
      [istiodService('1-30')],
      [istiodDeployment('1-30', 1)]
    );
    const refusedOpen = injectorsWithBackends(
      namespaceInjectors([{ jsonData: revisionWebhooks('1-29', { failurePolicy: 'Ignore' }) }]),
      answered([], [{ namespace: 'istio-system' }]),
      answered([]),
      answered([])
    );
    expect(podInjection(ns, {}, undefined, state([...refusedOpen, ...running]))).toBeUndefined();
    expect(podInjection(ns, {}, undefined, state(refusedOpen))).toBe('unchecked');
  });

  it('says nothing while the injectors are loading or none selects the namespace', () => {
    expect(podInjection(ns, {}, undefined, { loading: true, injectors: [] })).toBeUndefined();
    expect(podInjection({ 'istio.io/rev': '1-31' }, {}, undefined, withStoppedRevision)).toBe(
      undefined
    );
  });
});

// sidecarInjectorWebhook.enableNamespacesByDefault: the auto. webhook injects
// every namespace without an injection label, as read from a kind cluster.
describe('the auto. webhook of enableNamespacesByDefault', () => {
  const unlabelled = { 'kubernetes.io/metadata.name': 'apps' };
  const byDefault = (service?: string) =>
    namespaceInjectors(namespacesByDefault(service).map(jsonData => ({ jsonData })));
  const stopped: InjectorState = {
    loading: false,
    injectors: withBackends(
      byDefault('istiod-1-29'),
      [istiodService('1-29')],
      [istiodDeployment('1-29', 0)],
      [istiodSlice('1-29')]
    ),
  };

  it('is read beside the namespace webhooks, the deactivated one included', () => {
    expect(withNamespacesByDefault.injectors.map(i => `${i.configuration} ${i.webhook}`)).toEqual([
      'istio-sidecar-injector rev.namespace.sidecar-injector.istio.io',
      'istio-sidecar-injector namespace.sidecar-injector.istio.io',
      'istio-sidecar-injector auto.sidecar-injector.istio.io',
      'istio-sidecar-injector object.sidecar-injector.istio.io',
      'istio-revision-tag-default rev.namespace.sidecar-injector.istio.io',
      'istio-revision-tag-default namespace.sidecar-injector.istio.io',
      'istio-revision-tag-default auto.sidecar-injector.istio.io',
      'istio-revision-tag-default object.sidecar-injector.istio.io',
    ]);
  });

  // A Pod labelled sidecar.istio.io/inject=true skips auto. but goes to the
  // object. webhook beside it, which calls the same istiod.
  // A Pod labelled sidecar.istio.io/inject=true skips auto. and goes to the
  // object. webhook beside it, read only where auto. selects the namespace.
  it('reads the object. webhook beside it, for the namespaces auto. selects', () => {
    const object = withNamespacesByDefault.injectors.find(
      i => i.configuration === 'istio-revision-tag-default' && i.webhook.startsWith('object.')
    )!;
    expect(selectorText(object.objectSelector!)).toBe(
      'sidecar.istio.io/inject in (true), !istio.io/rev'
    );
    expect(selectorMatches(object.namespaceSelector, unlabelled)).toBe(true);
    expect(
      selectorMatches(object.namespaceSelector, { 'kubernetes.io/metadata.name': 'kube-system' })
    ).toBe(false);
    // Without auto., the object. webhook is not read.
    const [tag] = namespacesByDefault().slice(1);
    const withoutAuto = tag.webhooks.filter(w => !w.name.startsWith('auto.'));
    expect(
      namespaceInjectors([{ jsonData: { ...tag, webhooks: withoutAuto } }]).map(i => i.webhook)
    ).toEqual(['rev.namespace.sidecar-injector.istio.io', 'namespace.sidecar-injector.istio.io']);
  });

  // auto. skips a Pod that carries the label at all, and object. takes only
  // `true`: istiod never sees `yes`, so the Pod starts without a sidecar.
  it('calls no webhook for any other sidecar.istio.io/inject value', () => {
    for (const injectors of [withNamespacesByDefault, stopped]) {
      expect(
        podInjection(unlabelled, { 'sidecar.istio.io/inject': 'yes' }, undefined, injectors)
      ).toBe('not-called');
    }
  });

  it('selects a namespace without injection labels, but not the system ones', () => {
    expect(injectionCheck(unlabelled, undefined, withNamespacesByDefault)).toBe('selected');
    expect(
      injectionCheck(
        { 'kubernetes.io/metadata.name': 'kube-system' },
        undefined,
        withNamespacesByDefault
      )
    ).toBe('not-selected');
    expect(
      injectionCheck(
        { ...unlabelled, 'istio-injection': 'disabled' },
        undefined,
        withNamespacesByDefault
      )
    ).toBe('not-selected');
    expect(injectionCheck(unlabelled, undefined, withDefaultTag)).toBe('not-selected');
  });

  it('judges each Pod by the istiod behind it', () => {
    expect(injectionCheck(unlabelled, undefined, stopped)).toBe('stopped');
    expect(podInjection(unlabelled, {}, undefined, stopped)).toBe('rejected');
    expect(
      podInjection(unlabelled, { 'sidecar.istio.io/inject': 'true' }, undefined, stopped)
    ).toBe('rejected');
    expect(
      podInjection(unlabelled, { 'sidecar.istio.io/inject': 'false' }, undefined, stopped)
    ).toBe('not-called');
    // A revision's rev.object. webhook, which is not read, takes the Pod.
    expect(
      podInjection(unlabelled, { 'istio.io/rev': '1-30' }, undefined, stopped)
    ).toBeUndefined();
    expect(
      podInjection(
        unlabelled,
        { 'istio.io/rev': '1-30', 'sidecar.istio.io/inject': 'false' },
        undefined,
        stopped
      )
    ).toBe('not-called');
  });

  // The advice for a namespace out of the mesh is unchanged: every label it
  // offers keeps auto. from selecting it.
  it('leaves the enrolment advice as it was', () => {
    const served: InjectorState = {
      loading: false,
      injectors: withBackends(
        byDefault('istiod-1-29'),
        [istiodService('1-29')],
        [istiodDeployment('1-29', 1)],
        [istiodSlice('1-29', [true])]
      ),
    };
    for (const labels of [
      { 'kubernetes.io/metadata.name': 'kube-system' },
      { ...unlabelled, 'istio-injection': 'disabled' },
    ]) {
      expect(sidecarEnrolment(labels, undefined, served)).toEqual({
        state: 'known',
        labels: ['istio-injection=enabled'],
        removeInjection: false,
      });
    }
  });
});

describe('rejectedPods', () => {
  it('says every Pod but opted-out ones for the chart’s objectSelector', () => {
    expect(rejectedPods(stopped())).toEqual({ optOut: true, selectors: [] });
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
    ).toEqual({ optOut: false, selectors: ['team=payments, tier in (web,api), !canary'] });
  });

  // `kubectl` writes Exists on a label called `all` as `all`.
  it('keeps a selector that reads "all" apart from every Pod', () => {
    expect(
      rejectedPods(stopped({ objectSelector: { matchExpressions: [expr('all', 'Exists')] } }))
    ).toEqual({ optOut: false, selectors: ['all'] });
  });

  it('keeps the chart’s selector next to another, once each', () => {
    const payments = stopped({ objectSelector: { matchLabels: { team: 'payments' } } });
    expect(rejectedPods([...stopped(), ...payments, ...payments])).toEqual({
      optOut: true,
      selectors: ['team=payments'],
    });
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

describe('backendListOf', () => {
  const answered = { items: [], clusterResults: { a: {} } };
  const done = { state: 'complete', notRequested: [] as string[] };

  it('waits while the list loads', () => {
    expect(backendListOf(answered, { state: 'loading', notRequested: [] }, [])).toBeNull();
  });

  // A hidden namespace's injector must read unreadable, not "no Service".
  it('reports the namespaces the settings leave out as failed', () => {
    expect(backendListOf(answered, done, [{ namespace: 'istio-system' }])).toMatchObject({
      failures: [{ namespace: 'istio-system' }],
      answeredClusters: ['a'],
    });
  });

  it('counts a cluster Headlamp sent no list to as answered', () => {
    expect(backendListOf(answered, { ...done, notRequested: ['b'] }, [])).toMatchObject({
      answeredClusters: ['a', 'b'],
    });
  });
});

describe('stoppedRemedyParts', () => {
  const remedy = (...args: Parameters<typeof stoppedRemedyParts>) =>
    stoppedRemedyParts(...args)
      .map(part => part.text)
      .join('');

  it('says what to do by how they are down and how many', () => {
    expect(remedy('scaled-to-zero', 1)).toBe(
      'Scale it up, or relabel the namespace for a revision whose istiod is available.'
    );
    expect(remedy('unavailable', 2)).toBe(
      "Check their Deployments' events and pods to see why no pod is ready, or relabel the namespace for a revision whose istiod is available."
    );
    expect(remedy('unavailable', 1)).toMatch(/^Check its Deployment's events and pods/);
    expect(remedy('mixed', 2)).toMatch(/^Scale up or repair them, or relabel/);
    expect(stoppedRemedyParts('scaled-to-zero', 1).some(part => part.names)).toBe(false);
  });

  // The namespace already selects an injector that works, so relabelling
  // it would not help the pods that one is not called for.
  it('says to widen the objectSelector of the injectors beside them, by count', () => {
    expect(
      remedy('scaled-to-zero', 1, { configurations: ['istio-sidecar-injector-1-30'], webhooks: 1 })
    ).toBe(
      "Scale it up, or widen the other injector's objectSelector (in istio-sidecar-injector-1-30) to those pods."
    );
    expect(remedy('unavailable', 1, { configurations: ['a', 'b'], webhooks: 2 })).toBe(
      "Check its Deployment's events and pods to see why no pod is ready, or widen another injector's objectSelector (in a or b) to those pods."
    );
    expect(remedy('mixed', 2, { configurations: ['a', 'b', 'c'], webhooks: 3 })).toMatch(
      /^Scale up or repair them, or widen another injector's objectSelector \(in a, b, or c\)/
    );
    // Two webhooks of one configuration are still two injectors.
    expect(remedy('scaled-to-zero', 1, { configurations: ['a'], webhooks: 2 })).toMatch(
      /widen another injector's objectSelector \(in a\)/
    );
    expect(stoppedRemedyParts('scaled-to-zero', 1, { configurations: ['a'], webhooks: 1 })).toEqual(
      [
        { text: "Scale it up, or widen the other injector's objectSelector (in " },
        { text: 'a', names: true },
        { text: ') to those pods.' },
      ]
    );
  });

  // A webhook that fails closed rejects its pods whatever the others do:
  // measured on kind, a pod it is called for is refused until it goes, and
  // then starts without a sidecar unless another injector is called for it.
  // Widened first: removed first, the pods a controller keeps retrying
  // would start without a sidecar in between.
  it('says to widen, then remove the webhooks that reject pods, by count', () => {
    const web = { configurations: ['istio-sidecar-injector-1-30'], webhooks: 1 };
    expect(
      stoppedRemedyParts('unavailable', 1, web, { configurations: ['payments'], webhooks: 1 })
    ).toEqual([
      {
        text: "Check its Deployment's events and pods to see why no pod is ready, or widen the other injector's objectSelector (in ",
      },
      { text: 'istio-sidecar-injector-1-30', names: true },
      { text: ") to those pods, then remove the stopped injector's webhook (in " },
      { text: 'payments', names: true },
      { text: ').' },
    ]);
    expect(
      remedy('scaled-to-zero', 2, web, { configurations: ['a', 'b', 'c'], webhooks: 3 })
    ).toMatch(/then remove the stopped injectors' webhooks \(in a, b, and c\)\.$/);
    // Without one beside them, relabelling still takes the namespace from them.
    expect(remedy('scaled-to-zero', 1, undefined, { configurations: ['a'], webhooks: 1 })).toBe(
      'Scale it up, or relabel the namespace for a revision whose istiod is available.'
    );
  });
});

describe('istiodPodReasons', () => {
  const selector = { matchLabels: { app: 'istiod', 'istio.io/rev': '1-29' } };
  const reasons = (pods: any[]) => istiodPodReasons(pods, 'istiod-1-29', selector);

  it('names the waiting reason of a container that is not ready', () => {
    for (const waiting of ['CrashLoopBackOff', 'ImagePullBackOff', 'CreateContainerConfigError']) {
      expect(reasons([istiodPod('1-29', { waiting })])).toEqual([waiting]);
    }
  });

  // Measured on Kubernetes 1.37.0: a container that keeps exiting stays
  // terminated for its first back-offs, then waits, and runs for a moment
  // in between.
  it('names why a container that is not ready exited, or last exited', () => {
    for (const exited of ['Error', 'OOMKilled']) {
      expect(reasons([istiodPod('1-29', { exited })])).toEqual([exited]);
      // Running again, it may have exited long ago: said as history.
      expect(reasons([istiodPod('1-29', { restarted: exited })])).toEqual([
        `${exited} (last exit)`,
      ]);
    }
  });

  it('names an init container that waits, as Init:<reason>, before the container behind it', () => {
    expect(reasons([istiodPod('1-29', { initWaiting: 'CrashLoopBackOff' })])).toEqual([
      'Init:CrashLoopBackOff',
    ]);
  });

  it('skips an init container that exited 0', () => {
    expect(reasons([istiodPod('1-29', { initDone: true })])).toEqual([]);
    expect(reasons([istiodPod('1-29', { initDone: true, exited: 'Error' })])).toEqual(['Error']);
  });

  it('names why a Pod is not scheduled', () => {
    expect(reasons([istiodPod('1-29', { unscheduled: true })])).toEqual(['Unschedulable']);
  });

  it('says nothing for a container that runs, has not restarted and is not ready', () => {
    expect(reasons([istiodPod('1-29')])).toEqual([]);
  });

  // During a rollout the old Pods crash while the new ones cannot pull.
  it("names each reason of the Deployment's own live Pods once, by Pod name", () => {
    const pods = [
      istiodPod('1-29', { name: 'istiod-1-29-b', waiting: 'ErrImagePull' }),
      istiodPod('1-29', { name: 'istiod-1-29-c', waiting: 'CrashLoopBackOff' }),
      istiodPod('1-29', { name: 'istiod-1-29-a', waiting: 'CrashLoopBackOff' }),
      istiodPod('1-29', { name: 'istiod-1-29-d' }),
      istiodPod('1-29', { name: 'istiod-1-29-0', waiting: 'OOMKilled', terminating: true }),
      istiodPod('1-29', { name: 'istiod-1-29-1', waiting: 'OOMKilled', phase: 'Failed' }),
      istiodPod('1-30', { name: 'istiod-1-30-0', waiting: 'ImagePullBackOff' }),
    ];
    expect(reasons(pods)).toEqual(['CrashLoopBackOff', 'ErrImagePull']);
  });

  // A Job's Pod with istiod's labels is not istiod's.
  it("counts only the Pods whose ReplicaSet is the Deployment's", () => {
    const pull = { waiting: 'ImagePullBackOff' };
    expect(reasons([istiodPod('1-29', { ...pull, owner: { kind: 'Job', name: 'x' } })])).toEqual(
      []
    );
    expect(reasons([istiodPod('1-29', { ...pull, owner: null })])).toEqual([]);
    expect(
      reasons([istiodPod('1-29', { ...pull, owner: { kind: 'ReplicaSet', name: 'other-5f7c9' } })])
    ).toEqual([]);
  });

  it('says nothing without a selector', () => {
    expect(
      istiodPodReasons(
        [istiodPod('1-29', { waiting: 'CrashLoopBackOff' })],
        'istiod-1-29',
        undefined
      )
    ).toEqual([]);
  });
});

describe('withIstiodPodReasons', () => {
  const injectors = namespaceInjectors([
    { jsonData: revisionWebhooks('1-29') },
    { jsonData: revisionWebhooks('1-28') },
  ]);
  const deployments = [
    istiodDeployment('1-29', 1, { available: false }),
    istiodDeployment('1-28', 0),
  ];
  const judged = withBackends(
    injectors,
    [istiodService('1-29'), istiodService('1-28')],
    deployments,
    [istiodSlice('1-29', [false]), istiodSlice('1-28')]
  );
  const reasons = (pods: Parameters<typeof withIstiodPodReasons>[2], deps = deployments) =>
    withIstiodPodReasons(judged, answered(deps), pods).map(injector => injector.unavailableIstiods);
  const crashing = [istiodPod('1-29', { waiting: 'CrashLoopBackOff' })];

  it('lists Pods only where an istiod runs but is not available, by its selector', () => {
    expect(unavailableIstiodPods(judged, answered(deployments))).toEqual({
      namespaces: ['istio-system'],
      labelSelector: 'app=istiod,istio.io/rev=1-29',
    });
    expect(unavailableIstiodPods(withStoppedRevision.injectors, answered([]))).toEqual({
      namespaces: [],
    });
  });

  it('narrows the Pods to the labels every such istiod shares', () => {
    const two = withBackends(
      namespaceInjectors([
        { jsonData: revisionWebhooks('1-29') },
        { jsonData: revisionWebhooks('1-30') },
      ]),
      [istiodService('1-29'), istiodService('1-30')],
      [
        istiodDeployment('1-29', 1, { available: false }),
        istiodDeployment('1-30', 1, { available: false }),
      ]
    );
    const deps = [
      istiodDeployment('1-29', 1, { available: false }),
      istiodDeployment('1-30', 1, { available: false }),
    ];
    expect(unavailableIstiodPods(two, answered(deps)).labelSelector).toBe('app=istiod');
    // A Deployment not read, or one with only matchExpressions, leaves the namespace whole.
    expect(unavailableIstiodPods(two, answered(deps.slice(0, 1)))).toEqual({
      namespaces: ['istio-system'],
    });
  });

  it("replaces the Deployment's reason with the Pods'", () => {
    expect(reasons(answered(crashing))).toEqual([
      [{ istiod: 'istio-system/istiod-1-29', reason: 'CrashLoopBackOff' }],
      undefined,
    ]);
    expect(
      stoppedIstiodsText(
        stoppedIstiodGroups(
          ['istio-system/istiod-1-29'],
          withIstiodPodReasons(judged, answered(deployments), answered(crashing))[0]
            .unavailableIstiods
        )
      )
    ).toBe('istio-system/istiod-1-29, which is not available (CrashLoopBackOff)');
  });

  // Some Pods run and crash while a quota keeps the rest from being created.
  it('keeps a Deployment that cannot create Pods saying so after the Pods', () => {
    const quota = [
      istiodDeployment('1-29', 2, { available: false, replicaFailure: 'FailedCreate' }),
      istiodDeployment('1-28', 0),
    ];
    expect(reasons(answered(crashing), quota)[0]).toEqual([
      { istiod: 'istio-system/istiod-1-29', reason: 'CrashLoopBackOff, FailedCreate' },
    ]);
    expect(reasons(answered([]), quota)[0]).toEqual([
      { istiod: 'istio-system/istiod-1-29', reason: 'MinimumReplicasUnavailable' },
    ]);
  });

  it("keeps the Deployment's reason where the Pods say nothing or were not read", () => {
    const deploymentsReason = [
      [{ istiod: 'istio-system/istiod-1-29', reason: 'MinimumReplicasUnavailable' }],
      undefined,
    ];
    for (const pods of [
      null,
      answered(crashing, [{ namespace: 'istio-system' }]),
      answered(crashing, [{}]),
      answered([istiodPod('1-29')]),
      answered([]),
    ]) {
      expect(reasons(pods)).toEqual(deploymentsReason);
    }
  });

  it("reads each injector's Pods from its own cluster", () => {
    const inCluster = (cluster: string) =>
      namespaceInjectors([{ cluster, jsonData: revisionWebhooks('1-29') }]);
    const deps = answered([
      istiodDeployment('1-29', 1, { available: false, cluster: 'a' }),
      istiodDeployment('1-29', 1, { available: false, cluster: 'b' }),
    ]);
    const both = injectorsWithBackends(
      [...inCluster('a'), ...inCluster('b')],
      answered([istiodService('1-29', 'a'), istiodService('1-29', 'b')]),
      deps,
      answered([])
    );
    const pods: Parameters<typeof withIstiodPodReasons>[2] = {
      items: [istiodPod('1-29', { cluster: 'b', waiting: 'ImagePullBackOff' })],
      failures: [],
      answeredClusters: ['b'],
    };
    expect(
      withIstiodPodReasons(both, deps, pods).map(
        injector => injector.unavailableIstiods?.[0].reason
      )
    ).toEqual(['MinimumReplicasUnavailable', 'ImagePullBackOff']);
  });
});

describe('the words for stopped istiods', () => {
  const unavailable = [
    { istiod: 'ns/c', reason: 'MinimumReplicasUnavailable' },
    { istiod: 'ns/d' },
  ];

  it('groups them, scaled to zero first, then by reason', () => {
    const groups = stoppedIstiodGroups(['ns/d', 'ns/c', 'ns/b', 'ns/a'], unavailable);
    expect(groups).toEqual([
      { istiods: ['ns/a', 'ns/b'], unavailable: false },
      { istiods: ['ns/d'], unavailable: true },
      { istiods: ['ns/c'], unavailable: true, reason: 'MinimumReplicasUnavailable' },
    ]);
    expect(groups.map(stoppedGroupText)).toEqual([
      'scaled to zero',
      'not available (no Pod ready)',
      'not available (MinimumReplicasUnavailable)',
    ]);
  });

  it('writes them as one clause', () => {
    expect(stoppedIstiodsText(stoppedIstiodGroups(['ns/a', 'ns/b']))).toBe(
      'ns/a, ns/b, which are scaled to zero'
    );
    expect(stoppedIstiodsText(stoppedIstiodGroups(['ns/a', 'ns/c'], unavailable))).toBe(
      'ns/a, which is scaled to zero, and ns/c, which is not available (MinimumReplicasUnavailable)'
    );
    expect(
      stoppedIstiodsText(stoppedIstiodGroups(['ns/a', 'ns/b', 'ns/c', 'ns/d'], unavailable))
    ).toBe(
      'ns/a, ns/b, which are scaled to zero; ns/d, which is not available (no Pod ready); and ns/c, which is not available (MinimumReplicasUnavailable)'
    );
    expect([0, 1, 2].map(i => groupSeparator(i, 3))).toEqual(['', '; ', '; and ']);
  });

  it('says how they are down, by count', () => {
    expect(stoppedHow(['ns/a'])).toBe('scaled-to-zero');
    expect(stoppedHow(['ns/c', 'ns/d'], unavailable)).toBe('unavailable');
    expect(stoppedHow(['ns/a', 'ns/c'], unavailable)).toBe('mixed');
    expect(stoppedIstiodsNoun('scaled-to-zero', 1)).toBe('an istiod scaled to zero');
    expect(stoppedIstiodsNoun('scaled-to-zero', 2)).toBe('istiods scaled to zero');
    expect(stoppedIstiodsNoun('unavailable', 1)).toBe('an istiod that is not available');
    expect(stoppedIstiodsNoun('mixed', 2)).toBe('istiods that are scaled to zero or not available');
  });
});

// Advice for a namespace out of the mesh names a label only when an injector
// with a serving istiod confirmed behind it would select the namespace for it.
describe('sidecarEnrolment', () => {
  // Revision webhooks with a running istiod behind each of `running`.
  const revisionOnly = (running: string[], ...configs: any[]): InjectorState => ({
    loading: false,
    injectors: withBackends(
      namespaceInjectors(configs.map(jsonData => ({ jsonData }))),
      running.map(revision => istiodService(revision)),
      running.map(revision => istiodDeployment(revision, 1)),
      running.map(revision => istiodSlice(revision, [true]))
    ),
  });
  // The default tag's webhooks name no Service; here an istiod is seen serving them.
  const served = (state: InjectorState): InjectorState => ({
    ...state,
    injectors: state.injectors.map(injector => ({ ...injector, serving: 'served' })),
  });

  it('waits for the webhooks, and says when they could not be read', () => {
    expect(sidecarEnrolment({}, undefined, undefined)).toEqual({ state: 'loading' });
    expect(sidecarEnrolment({}, undefined, { loading: true, injectors: [] })).toEqual({
      state: 'loading',
    });
    expect(sidecarEnrolment({}, undefined, unreadable)).toEqual({ state: 'unverified' });
    expect(
      sidecarEnrolment({}, 'a', { loading: false, injectors: [], unreadableClusters: ['a'] })
    ).toEqual({ state: 'unverified' });
  });

  it('names istio-injection=enabled when the default revision serves it', () => {
    expect(sidecarEnrolment({}, undefined, served(withDefaultTag))).toEqual({
      state: 'known',
      labels: ['istio-injection=enabled'],
      removeInjection: false,
    });
    // Set over an opt-out, the same key.
    expect(
      sidecarEnrolment({ 'istio-injection': 'disabled' }, undefined, served(withDefaultTag))
    ).toEqual({
      state: 'known',
      labels: ['istio-injection=enabled'],
      removeInjection: false,
    });
  });

  it('names the revision of a revision-only install, which ignores istio-injection', () => {
    expect(
      sidecarEnrolment({}, undefined, revisionOnly(['1-30'], revisionWebhooks('1-30')))
    ).toEqual({
      state: 'known',
      labels: ['istio.io/rev=1-30'],
      removeInjection: false,
    });
  });

  it('prefers a revision tag over the revisions behind it', () => {
    const tagged = revisionOnly(
      ['1-30'],
      revisionWebhooks('1-30'),
      revisionWebhooks('1-30', { selects: 'prod', name: 'istio-revision-tag-prod' })
    );
    expect(sidecarEnrolment({}, undefined, tagged)).toMatchObject({
      labels: ['istio.io/rev=prod'],
    });
  });

  it('names istio.io/rev=default over the other revisions when it works', () => {
    const tagged = revisionOnly(
      ['1-29', '1-30'],
      revisionWebhooks('1-29'),
      revisionWebhooks('1-30'),
      revisionWebhooks('1-30', { selects: 'default', name: 'istio-revision-tag-default' }),
      revisionWebhooks('1-29', { selects: 'prod', name: 'istio-revision-tag-prod' })
    );
    expect(sidecarEnrolment({}, undefined, tagged)).toMatchObject({
      labels: ['istio.io/rev=default'],
    });
  });

  it('waits while the istiods behind the webhooks are read', () => {
    const pending: InjectorState = {
      loading: false,
      injectors: withDefaultTag.injectors.map(injector => ({ ...injector, serving: 'pending' })),
    };
    expect(sidecarEnrolment({}, undefined, pending)).toEqual({ state: 'loading' });
  });

  // A fail-closed webhook whose Service is gone, or lacks its port, rejects the Pod.
  it('offers no revision whose Service or port cannot be found', () => {
    const noService = revisionOnly([], revisionWebhooks('1-30'));
    expect(sidecarEnrolment({}, undefined, noService)).toEqual({ state: 'unverified' });
    const noPort: InjectorState = {
      loading: false,
      injectors: withBackends(
        namespaceInjectors([{ jsonData: revisionWebhooks('1-30') }]),
        [
          {
            ...istiodService('1-30'),
            jsonData: {
              spec: {
                selector: { app: 'istiod', 'istio.io/rev': '1-30' },
                ports: ISTIOD_PORTS.filter(p => p.port !== 443),
              },
            },
          },
        ],
        [istiodDeployment('1-30', 1)],
        [istiodSlice('1-30', [true])]
      ),
    };
    expect(noPort.injectors[0].serving).toBe('unknown');
    expect(sidecarEnrolment({}, undefined, noPort)).toEqual({ state: 'unverified' });
  });

  it('offers no label another injector it calls might reject, unless that one fails open', () => {
    const beside = (failurePolicy: string) =>
      revisionOnly(
        ['1-30'],
        revisionWebhooks('1-30'),
        revisionWebhooks('1-31', { selects: '1-30', failurePolicy })
      );
    expect(sidecarEnrolment({}, undefined, beside('Fail'))).toEqual({ state: 'unverified' });
    expect(sidecarEnrolment({}, undefined, beside('Ignore'))).toMatchObject({
      labels: ['istio.io/rev=1-30'],
    });
    // Failing open with no istiod seen serving, Pods start without a sidecar.
    const unseen = revisionOnly([], revisionWebhooks('1-30', { failurePolicy: 'Ignore' }));
    expect(sidecarEnrolment({}, undefined, unseen)).toEqual({ state: 'unverified' });
  });

  it('offers no label whose istiod could not be checked', () => {
    const unreadableIstiod: InjectorState = {
      loading: false,
      injectors: withDefaultTag.injectors.map(injector => ({ ...injector, serving: 'unreadable' })),
    };
    expect(sidecarEnrolment({}, undefined, unreadableIstiod)).toEqual({ state: 'unverified' });
  });

  it('never names a revision whose istiod is stopped', () => {
    expect(sidecarEnrolment({}, undefined, withStoppedRevision)).toMatchObject({
      labels: ['istio.io/rev=1-30'],
    });
  });

  // Setting istio-injection=enabled would move it to the default revision instead.
  it('asks only to remove istio-injection from a namespace already labelled istio.io/rev', () => {
    expect(
      sidecarEnrolment(
        { 'istio-injection': 'disabled', 'istio.io/rev': 'default' },
        undefined,
        served(withDefaultTag)
      )
    ).toEqual({ state: 'known', labels: [], removeInjection: true });
  });

  it('says istio-injection has to go before a revision label works', () => {
    expect(
      sidecarEnrolment(
        { 'istio-injection': 'disabled' },
        undefined,
        revisionOnly(['1-30'], revisionWebhooks('1-30'))
      )
    ).toEqual({ state: 'known', labels: ['istio.io/rev=1-30'], removeInjection: true });
  });

  it('names nothing when no injector would select the namespace', () => {
    expect(sidecarEnrolment({}, undefined, withoutDefaultTag)).toEqual({
      state: 'known',
      labels: [],
      removeInjection: false,
    });
    expect(sidecarEnrolment({}, 'b', served(withDefaultTag))).toMatchObject({ labels: [] });
  });
});
