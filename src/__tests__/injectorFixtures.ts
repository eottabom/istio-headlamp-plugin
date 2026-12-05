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
export const istiodService = (revision: string, cluster?: string) => ({
  cluster,
  metadata: { name: `istiod-${revision}`, namespace: 'istio-system' },
  jsonData: { spec: { selector: { app: 'istiod', 'istio.io/rev': revision } } },
});
/** `podsLeft`: Pods not yet gone after scaling to zero (`status.replicas`). */
export const istiodDeployment = (
  revision: string,
  replicas: number,
  { podsLeft = 0, cluster }: { podsLeft?: number; cluster?: string } = {}
) => ({
  cluster,
  metadata: { name: `istiod-${revision}`, namespace: 'istio-system' },
  jsonData: {
    spec: {
      replicas,
      template: {
        metadata: { labels: { app: 'istiod', 'istio.io/rev': revision, istio: 'istiod' } },
      },
    },
    status: { replicas: replicas > 0 ? replicas : podsLeft },
  },
});

/**
 * The EndpointSlice of `istiod-<rev>`, one endpoint per entry of `ready`;
 * a Service with no Pod behind it keeps a slice with none.
 */
export const istiodSlice = (
  revision: string,
  ready: boolean[] = [],
  { cluster }: { cluster?: string } = {}
) => ({
  cluster,
  metadata: {
    name: `istiod-${revision}-x7k2p`,
    namespace: 'istio-system',
    labels: { 'kubernetes.io/service-name': `istiod-${revision}` },
  },
  jsonData: {
    endpoints: ready.map((r, i) => ({ addresses: [`10.0.0.${i + 1}`], conditions: { ready: r } })),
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
