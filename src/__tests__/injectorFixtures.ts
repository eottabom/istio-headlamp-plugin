import {
  BackendList,
  InjectorState,
  injectorsWithBackends,
  NamespaceInjector,
  namespaceInjectors,
} from '../lib/injectionParse';

export const expr = (key: string, operator: string, values?: string[]) => ({
  key,
  operator,
  values,
});

/**
 * The webhooks of an Istio 1.30 default install with a `default` revision tag,
 * as read from a kind cluster. `istioctl tag set default` deactivates the
 * install's own webhooks with a never-matching selector and the tag's
 * configuration does the injecting.
 */
const neverMatch = { matchLabels: { 'istio.io/deactivated': 'never-match' } };
export const installWebhooks = {
  metadata: { name: 'istio-sidecar-injector' },
  webhooks: [
    { name: 'rev.namespace.sidecar-injector.istio.io', namespaceSelector: neverMatch },
    { name: 'rev.object.sidecar-injector.istio.io', namespaceSelector: neverMatch },
    { name: 'namespace.sidecar-injector.istio.io', namespaceSelector: neverMatch },
    { name: 'object.sidecar-injector.istio.io', namespaceSelector: neverMatch },
  ],
};
export const defaultTag = {
  metadata: { name: 'istio-revision-tag-default' },
  webhooks: [
    {
      name: 'rev.namespace.sidecar-injector.istio.io',
      namespaceSelector: {
        matchExpressions: [
          expr('istio.io/rev', 'In', ['default']),
          expr('istio-injection', 'DoesNotExist'),
        ],
      },
    },
    {
      name: 'rev.object.sidecar-injector.istio.io',
      namespaceSelector: {
        matchExpressions: [
          expr('istio.io/rev', 'DoesNotExist'),
          expr('istio-injection', 'DoesNotExist'),
        ],
      },
    },
    {
      name: 'namespace.sidecar-injector.istio.io',
      namespaceSelector: { matchExpressions: [expr('istio-injection', 'In', ['enabled'])] },
    },
    {
      name: 'object.sidecar-injector.istio.io',
      namespaceSelector: {
        matchExpressions: [
          expr('istio-injection', 'DoesNotExist'),
          expr('istio.io/rev', 'DoesNotExist'),
        ],
      },
    },
  ],
};
export const unrelated = {
  metadata: { name: 'cert-manager-webhook' },
  webhooks: [{ name: 'webhook.cert-manager.io' }],
};

export const withDefaultTag: InjectorState = {
  loading: false,
  injectors: namespaceInjectors([{ jsonData: installWebhooks }, { jsonData: defaultTag }]),
};
/** The same cluster after `istioctl tag remove default`. */
export const withoutDefaultTag: InjectorState = {
  loading: false,
  injectors: namespaceInjectors([{ jsonData: installWebhooks }, { jsonData: unrelated }]),
};
/** Listing MutatingWebhookConfigurations was refused. */
export const unreadable: InjectorState = { loading: false, injectors: [], unreadable: true };

/**
 * A revision install as the istiod chart (1.30.1) writes it: the webhook
 * calls the `istiod-<rev>` Service, which selects the revision's Pods by
 * `istio.io/rev`, and fails closed. `selects` is the `istio.io/rev` value the
 * webhook selects, the revision itself or a tag pointing at it.
 */
export const revisionWebhooks = (
  revision: string,
  {
    selects = revision,
    name = `istio-sidecar-injector-${revision}`,
    failurePolicy = 'Fail',
    objectSelector,
  }: {
    selects?: string;
    name?: string;
    failurePolicy?: string;
    objectSelector?: any;
  } = {}
) => ({
  metadata: { name },
  webhooks: [
    {
      name: 'rev.namespace.sidecar-injector.istio.io',
      clientConfig: {
        service: {
          name: `istiod-${revision}`,
          namespace: 'istio-system',
          path: '/inject',
          port: 443,
        },
      },
      failurePolicy,
      namespaceSelector: {
        matchExpressions: [
          expr('istio.io/rev', 'In', [selects]),
          expr('istio-injection', 'DoesNotExist'),
        ],
      },
      objectSelector: objectSelector ?? {
        matchExpressions: [expr('sidecar.istio.io/inject', 'NotIn', ['false'])],
      },
    },
  ],
});
/** The istiod Service's ports, as read from a kind cluster (1.30.1). */
export const ISTIOD_PORTS = [
  { name: 'grpc-xds', port: 15010, targetPort: 15010 },
  { name: 'https-dns', port: 15012, targetPort: 15012 },
  { name: 'https-webhook', port: 443, targetPort: 15017 },
  { name: 'http-monitoring', port: 15014, targetPort: 15014 },
];
export const istiodService = (revision: string, cluster?: string) => ({
  cluster,
  metadata: { name: `istiod-${revision}`, namespace: 'istio-system' },
  jsonData: {
    spec: { selector: { app: 'istiod', 'istio.io/rev': revision }, ports: ISTIOD_PORTS },
  },
});
/**
 * The Deployment of `istiod-<rev>`. `podsLeft`: Pods not yet gone after
 * scaling to zero (`status.replicas`). `available` sets its `Available`
 * condition, with `reason` (the controller's own by default), and its
 * `readyReplicas`; absent, it reports neither, as before its status is
 * written. `replicaFailure` adds a `ReplicaFailure` condition with that
 * reason, as when a quota refuses its Pods.
 */
export const istiodDeployment = (
  revision: string,
  replicas: number,
  {
    podsLeft = 0,
    cluster,
    available,
    reason = available ? 'MinimumReplicasAvailable' : 'MinimumReplicasUnavailable',
    replicaFailure,
  }: {
    podsLeft?: number;
    cluster?: string;
    available?: boolean;
    reason?: string;
    replicaFailure?: string;
  } = {}
) => ({
  cluster,
  metadata: { name: `istiod-${revision}`, namespace: 'istio-system' },
  jsonData: {
    spec: {
      replicas,
      selector: { matchLabels: { app: 'istiod', 'istio.io/rev': revision } },
      template: {
        metadata: { labels: { app: 'istiod', 'istio.io/rev': revision, istio: 'istiod' } },
      },
    },
    status: {
      replicas: replicas > 0 ? replicas : podsLeft,
      ...(available === undefined ? {} : { readyReplicas: available ? replicas : 0 }),
      ...(available === undefined
        ? {}
        : {
            conditions: [
              { type: 'Progressing', status: 'True', reason: 'NewReplicaSetAvailable' },
              { type: 'Available', status: available ? 'True' : 'False', reason },
              ...(replicaFailure
                ? [{ type: 'ReplicaFailure', status: 'True', reason: replicaFailure }]
                : []),
            ],
          }),
    },
  },
});

/**
 * The EndpointSlice of `istiod-<rev>`, one endpoint per entry of `ready`;
 * a Service with no Pod behind it keeps a slice with none. `ports` are the
 * Service ports it carries, by name, every one by default.
 */
export const istiodSlice = (
  revision: string,
  ready: boolean[] = [],
  { cluster, ports = ISTIOD_PORTS.map(p => p.name) }: { cluster?: string; ports?: string[] } = {}
) => ({
  cluster,
  metadata: {
    name: `istiod-${revision}-x7k2p`,
    namespace: 'istio-system',
    labels: { 'kubernetes.io/service-name': `istiod-${revision}` },
  },
  jsonData: {
    ports: ports.map(name => ({
      name,
      port: ISTIOD_PORTS.find(p => p.name === name)?.targetPort,
      protocol: 'TCP',
    })),
    endpoints: ready.map((r, i) => ({ addresses: [`10.0.0.${i + 1}`], conditions: { ready: r } })),
  },
});

/**
 * A Pod of `istiod-<rev>` that is not ready. `waiting` is its container's
 * waiting reason, `exited` the reason it last exited with (`exitCode` 1),
 * `initWaiting` an init container's waiting reason, `initDone` an init
 * container that exited 0 and reports not ready, `restarted` the reason it
 * last exited with before running again; with none, the container runs
 * and fails its readiness probe. `unscheduled` leaves it Pending
 * with no container started. It belongs to the Deployment through the
 * ReplicaSet `istiod-<rev>-5f7c9`; `owner` sets another controller, or
 * none with `null`.
 */
export const istiodPod = (
  revision: string,
  {
    name = `istiod-${revision}-5f7c9-abcde`,
    waiting,
    exited,
    initWaiting,
    initDone,
    restarted,
    unscheduled,
    phase = unscheduled ? 'Pending' : 'Running',
    terminating,
    cluster,
    owner = { kind: 'ReplicaSet', name: `istiod-${revision}-5f7c9` },
  }: {
    name?: string;
    waiting?: string;
    exited?: string;
    initWaiting?: string;
    initDone?: boolean;
    restarted?: string;
    unscheduled?: boolean;
    phase?: string;
    terminating?: boolean;
    cluster?: string;
    owner?: { kind: string; name: string } | null;
  } = {}
) => ({
  cluster,
  metadata: {
    name,
    namespace: 'istio-system',
    labels: {
      app: 'istiod',
      'istio.io/rev': revision,
      istio: 'istiod',
      'pod-template-hash': '5f7c9',
    },
  },
  jsonData: {
    metadata: {
      ...(owner ? { ownerReferences: [{ ...owner, controller: true }] } : {}),
      ...(terminating ? { deletionTimestamp: '2026-12-09T00:00:00Z' } : {}),
    },
    status: {
      phase,
      conditions: [
        unscheduled
          ? { type: 'PodScheduled', status: 'False', reason: 'Unschedulable' }
          : { type: 'PodScheduled', status: 'True' },
        { type: 'Ready', status: 'False', reason: 'ContainersNotReady' },
      ],
      ...(initWaiting || initDone
        ? {
            initContainerStatuses: [
              {
                name: 'init',
                ready: false,
                state: initWaiting
                  ? { waiting: { reason: initWaiting } }
                  : { terminated: { reason: 'Completed', exitCode: 0 } },
              },
            ],
          }
        : {}),
      ...(unscheduled
        ? {}
        : {
            containerStatuses: [
              {
                name: 'discovery',
                ready: false,
                ...(restarted
                  ? {
                      restartCount: 3,
                      lastState: { terminated: { reason: restarted, exitCode: 1 } },
                    }
                  : {}),
                state: initWaiting
                  ? { waiting: { reason: 'PodInitializing' } }
                  : waiting
                  ? { waiting: { reason: waiting } }
                  : exited
                  ? { terminated: { reason: exited, exitCode: 1 } }
                  : { running: { startedAt: '2026-12-09T00:00:00Z' } },
              },
            ],
          }),
    },
  },
});

/** A backend list that answered, failing in `failures`. */
export const answered = (
  items: any[],
  failures: { cluster?: string; namespace?: string }[] = []
): BackendList => ({ items, failures });

/**
 * `injectorsWithBackends` with lists that answered; `null` for one still
 * pending. The EndpointSlices default to none, as with every Pod gone.
 */
export const withBackends = (
  injectors: NamespaceInjector[],
  services: any[] | null,
  deployments: any[] | null,
  slices: any[] | null = []
) =>
  injectorsWithBackends(
    injectors,
    services && answered(services),
    deployments && answered(deployments),
    slices && answered(slices)
  );

/** `1-29` scaled to zero after `1-30` was installed, both webhooks left in place. */
export const withStoppedRevision: InjectorState = {
  loading: false,
  injectors: withBackends(
    namespaceInjectors([
      { jsonData: revisionWebhooks('1-29') },
      { jsonData: revisionWebhooks('1-30') },
    ]),
    [istiodService('1-29'), istiodService('1-30')],
    [istiodDeployment('1-29', 0), istiodDeployment('1-30', 1)],
    [istiodSlice('1-29'), istiodSlice('1-30', [true])]
  ),
};

/**
 * The webhooks of an Istio 1.30.1 install with
 * `sidecarInjectorWebhook.enableNamespacesByDefault=true`, as read from a kind
 * cluster: the install's own configuration, `auto.` included, is deactivated,
 * and the `default` tag's injects, `auto.` taking every namespace without an
 * injection label. `service` is the istiod Service they call.
 */
export const namespacesByDefault = (service = 'istiod') => {
  const call = {
    clientConfig: {
      service: { name: service, namespace: 'istio-system', path: '/inject', port: 443 },
    },
    failurePolicy: 'Fail',
  };
  const notOptedOut = { matchExpressions: [expr('sidecar.istio.io/inject', 'NotIn', ['false'])] };
  const tag = {
    metadata: { name: 'istio-revision-tag-default' },
    webhooks: [
      {
        name: 'rev.namespace.sidecar-injector.istio.io',
        ...call,
        namespaceSelector: {
          matchExpressions: [
            expr('istio.io/rev', 'In', ['default']),
            expr('istio-injection', 'DoesNotExist'),
          ],
        },
        objectSelector: notOptedOut,
      },
      {
        name: 'rev.object.sidecar-injector.istio.io',
        ...call,
        namespaceSelector: {
          matchExpressions: [
            expr('istio.io/rev', 'DoesNotExist'),
            expr('istio-injection', 'DoesNotExist'),
          ],
        },
        objectSelector: {
          matchExpressions: [
            expr('sidecar.istio.io/inject', 'NotIn', ['false']),
            expr('istio.io/rev', 'In', ['default']),
          ],
        },
      },
      {
        name: 'namespace.sidecar-injector.istio.io',
        ...call,
        namespaceSelector: { matchExpressions: [expr('istio-injection', 'In', ['enabled'])] },
        objectSelector: notOptedOut,
      },
      {
        name: 'object.sidecar-injector.istio.io',
        ...call,
        namespaceSelector: {
          matchExpressions: [
            expr('istio-injection', 'DoesNotExist'),
            expr('istio.io/rev', 'DoesNotExist'),
          ],
        },
        objectSelector: {
          matchExpressions: [
            expr('sidecar.istio.io/inject', 'In', ['true']),
            expr('istio.io/rev', 'DoesNotExist'),
          ],
        },
      },
      {
        name: 'auto.sidecar-injector.istio.io',
        ...call,
        namespaceSelector: {
          matchExpressions: [
            expr('istio-injection', 'DoesNotExist'),
            expr('istio.io/rev', 'DoesNotExist'),
            expr('kubernetes.io/metadata.name', 'NotIn', [
              'kube-system',
              'kube-public',
              'kube-node-lease',
              'local-path-storage',
            ]),
          ],
        },
        objectSelector: {
          matchExpressions: [
            expr('sidecar.istio.io/inject', 'DoesNotExist'),
            expr('istio.io/rev', 'DoesNotExist'),
          ],
        },
      },
    ],
  };
  const install = {
    metadata: { name: 'istio-sidecar-injector' },
    webhooks: tag.webhooks.map(webhook => ({
      ...webhook,
      namespaceSelector: neverMatch,
      objectSelector: neverMatch,
    })),
  };
  return [install, tag];
};

export const withNamespacesByDefault: InjectorState = {
  loading: false,
  injectors: namespaceInjectors(namespacesByDefault().map(jsonData => ({ jsonData }))),
};
