/**
 * Whether an Istio sidecar injector would select a namespace, read from the
 * MutatingWebhookConfigurations Istio installs. Pure: no React or Headlamp.
 *
 * Namespace labels alone cannot answer this. `istio.io/rev=default` is selected
 * only while the unrevisioned install or a `default` revision tag has an active
 * webhook, and a revision-only install with no `default` tag selects nothing.
 * The webhooks' own namespace selectors are the authority.
 */

import { isRunningIstiod, istiodAnswers, istiodUnavailable } from './controlPlaneParse';
import { REVISION, SIDECAR_INJECTION } from './labels';
import { podFinished } from './podPhase';

export interface LabelSelectorRequirement {
  key: string;
  operator: string;
  values?: string[];
}

export interface LabelSelector {
  matchLabels?: Record<string, string>;
  matchExpressions?: LabelSelectorRequirement[];
}

/** Kubernetes label selector semantics; an absent selector matches everything. */
export function selectorMatches(
  selector: LabelSelector | null | undefined,
  labels: Record<string, string> | null | undefined
): boolean {
  if (!selector) return true;
  const own = labels ?? {};
  const has = (key: string) => Object.prototype.hasOwnProperty.call(own, key);

  const labelsMatch = Object.entries(selector.matchLabels ?? {}).every(
    ([key, value]) => has(key) && own[key] === value
  );
  return (
    labelsMatch &&
    (selector.matchExpressions ?? []).every(({ key, operator, values = [] }) => {
      switch (operator) {
        case 'In':
          return has(key) && values.includes(own[key]);
        case 'NotIn':
          return !has(key) || !values.includes(own[key]);
        case 'Exists':
          return has(key);
        case 'DoesNotExist':
          return !has(key);
        default:
          // The API server rejects other operators; match nothing rather than guess.
          return false;
      }
    })
  );
}

/**
 * The webhooks that inject a whole namespace: `namespace.` for
 * `istio-injection=enabled`, `rev.namespace.` for `istio.io/rev`, `auto.` for
 * a namespace with neither (the chart's
 * `sidecarInjectorWebhook.enableNamespacesByDefault`), and the single
 * `sidecar-injector.istio.io` of older releases. The `object.` webhooks act on
 * pods that opt in by their own label, which says nothing about the namespace;
 * one is read only beside `auto.` (`namespaceInjectors`).
 */
const NAMESPACE_INJECTOR = /^(?:(?:rev\.)?namespace\.|auto\.)?sidecar-injector\.istio\.io$/;

const AUTO_INJECTOR = 'auto.sidecar-injector.istio.io';
const OBJECT_INJECTOR = 'object.sidecar-injector.istio.io';

/** One selector that matches what both match, `matchLabels` written as `In`. */
function bothSelectors(
  a: LabelSelector | null | undefined,
  b: LabelSelector | null | undefined
): LabelSelector {
  const expressions = (selector: LabelSelector | null | undefined) => [
    ...Object.entries(selector?.matchLabels ?? {}).map(([key, value]) => ({
      key,
      operator: 'In',
      values: [value],
    })),
    ...(selector?.matchExpressions ?? []),
  ];
  return { matchExpressions: [...expressions(a), ...expressions(b)] };
}

export interface NamespaceInjector {
  /** The cluster the webhook configuration was read from. */
  cluster?: string;
  configuration: string;
  webhook: string;
  namespaceSelector?: LabelSelector | null;
  /**
   * Which Pods the webhook is called for. The chart's skips Pods labelled
   * `sidecar.istio.io/inject=false` (`OPT_OUT_SELECTOR`); absent calls it for every Pod.
   */
  objectSelector?: LabelSelector | null;
  /**
   * The Service the API server calls (`clientConfig.service`, its `port`
   * defaulting to 443); absent for a `url` webhook.
   */
  service?: { namespace: string; name: string; port: number };
  /** `Fail` (the default) rejects the Pod when the call fails; `Ignore` skips the webhook. */
  failurePolicy?: string;
  /** Whether a running istiod is behind `service`; see `injectorsWithBackends`. */
  serving?: InjectorServing;
  /**
   * With `stopped`, the istiod Deployments behind `service`, `namespace/name`:
   * each scaled to zero, or running but not available (`istiodUnavailable`).
   */
  stoppedIstiods?: string[];
  /**
   * Of `stoppedIstiods`, those that run but are not available. The
   * others are scaled to zero.
   */
  unavailableIstiods?: UnavailableIstiod[];
}

/** A stopped istiod that runs but is not available (`istiodUnavailable`). */
export interface UnavailableIstiod {
  /** `namespace/name` */
  istiod: string;
  /**
   * Why, when the Deployment says (`istiodUnavailable`): e.g. `FailedCreate`
   * when Pods cannot be created, `MinimumReplicasUnavailable` otherwise.
   */
  reason?: string;
}

/**
 * - `served`: a running istiod (`isRunningIstiod`) with a ready Pod
 *   (`istiodAnswers`), or a ready endpoint, is behind the Service.
 * - `stopped`: every istiod Deployment behind it is scaled to zero or has
 *   no ready Pod, and the Service has no ready or still serving endpoint
 *   for the webhook's port, so the call fails.
 * - `unknown`: cannot be told from what is installed (a `url` webhook, a
 *   Service without a selector, istiod Deployment or the webhook's port,
 *   or unready endpoints with every istiod scaled to zero), and the verdict
 *   stays as the selectors give it.
 * - `inconclusive`: no Pod is ready, but a terminating endpoint still
 *   serves, so the call may or may not be answered.
 * - `pending`: a list it needs has not answered yet.
 * - `unreadable`: a list it needs failed for the Service's cluster and
 *   namespace, usually 403.
 */
export type InjectorServing =
  | 'served'
  | 'stopped'
  | 'unknown'
  | 'inconclusive'
  | 'pending'
  | 'unreadable';

/** The `objectSelector` the istiod chart gives its namespace injectors. */
const OPT_OUT_KEY = 'sidecar.istio.io/inject';

export function namespaceInjectors(
  configurations: { cluster?: string; jsonData?: any }[] | null | undefined
): NamespaceInjector[] {
  return (configurations ?? []).flatMap(configuration =>
    ((configuration.jsonData?.webhooks ?? []) as any[])
      .filter(webhook => NAMESPACE_INJECTOR.test(webhook?.name ?? ''))
      .flatMap(webhook => {
        const injector = injectorOf(configuration, webhook, webhook.namespaceSelector);
        // A Pod labelled sidecar.istio.io/inject=true skips `auto.`, and in
        // the namespaces `auto.` selects the `object.` webhook beside it
        // takes the Pod, so it is read there too, as an injector of those
        // namespaces alone.
        const object =
          webhook.name === AUTO_INJECTOR
            ? ((configuration.jsonData?.webhooks ?? []) as any[]).find(
                other => other?.name === OBJECT_INJECTOR
              )
            : undefined;
        return object
          ? [
              injector,
              injectorOf(
                configuration,
                object,
                bothSelectors(webhook.namespaceSelector, object.namespaceSelector)
              ),
            ]
          : [injector];
      })
  );
}

function injectorOf(
  configuration: { cluster?: string; jsonData?: any },
  webhook: any,
  namespaceSelector: LabelSelector | null | undefined
): NamespaceInjector {
  const service = webhook.clientConfig?.service;
  return {
    cluster: configuration.cluster,
    configuration: configuration.jsonData?.metadata?.name ?? '',
    webhook: webhook.name,
    namespaceSelector,
    ...(webhook.objectSelector ? { objectSelector: webhook.objectSelector } : {}),
    ...(service?.namespace && service?.name
      ? {
          service: {
            namespace: service.namespace,
            name: service.name,
            port: typeof service.port === 'number' ? service.port : 443,
          },
        }
      : {}),
    ...(webhook.failurePolicy ? { failurePolicy: webhook.failurePolicy } : {}),
  };
}

interface BackendObject {
  cluster?: string;
  metadata: { name: string; namespace?: string; labels?: Record<string, string> };
  jsonData?: any;
}

/**
 * A list read from the injectors' Service namespaces: `null` until it
 * answers, then what came back and the scopes (cluster, namespace) that
 * failed. A failure without a scope covers every one. `answeredClusters`,
 * when given, are the clusters that answered: one still on its way is
 * pending although another already answered.
 */
export type BackendList = {
  items: BackendObject[];
  failures: { cluster?: string; namespace?: string }[];
  answeredClusters?: string[];
} | null;

/**
 * A backend `useList()` result as `injectorsWithBackends` reads it: `null`
 * while the list is still loading, then what came back and where it failed. A
 * namespace the cluster settings leave out (`hidden`) counts as failed, so its
 * injector reads `unreadable` rather than as having no Service. A cluster
 * Headlamp sent no list to (`unsent`) has answered with nothing.
 */
export function backendListOf(
  query: {
    items: unknown[] | null;
    error?: unknown;
    errors?: unknown[] | null;
    clusterResults?: Record<string, unknown> | null;
  },
  list: { state: string; notRequested: string[] },
  hidden: Array<{ cluster?: string; namespace: string }>
): BackendList {
  if (list.state === 'loading') return null;
  // Headlamp keeps a result per cluster once it answers; the items of one
  // cluster arrive while another is still on its way.
  const answered = query.clusterResults
    ? [...new Set([...Object.keys(query.clusterResults), ...list.notRequested])].sort()
    : undefined;
  return {
    items: (query.items ?? []) as BackendObject[],
    failures: [...backendFailures([query.error, ...(query.errors ?? [])]), ...hidden],
    ...(answered ? { answeredClusters: answered } : {}),
  };
}

/** The label EndpointSlices carry for the Service they belong to. */
const SERVICE_NAME_LABEL = 'kubernetes.io/service-name';

/**
 * Marks each injector with whether a running istiod is behind its Service
 * (`serving`). The istiod chart's Service selects istiod Pods by label
 * (`istio: pilot`, or `istio.io/rev` for a revision), so the Deployments
 * whose Pod template matches the Service's selector are the ones behind it.
 * Other Pods can carry the same labels, so the Service's EndpointSlices
 * have the last word: `stopped` only when there are such Deployments, none
 * with a ready Pod (`istiodAnswers`), and no ready or still serving
 * endpoint is left for the Service port the webhook calls either. Slices for its other ports (xDS, monitoring)
 * say nothing about that one.
 * Each injector is judged from its own cluster and namespace, so a list
 * that failed elsewhere does not hide the answer.
 */
export function injectorsWithBackends(
  injectors: NamespaceInjector[],
  services: BackendList,
  deployments: BackendList,
  endpointSlices: BackendList
): NamespaceInjector[] {
  return injectors.map(injector => {
    const { service } = injector;
    if (!service) return { ...injector, serving: 'unknown' };
    const here = (o: BackendObject) =>
      o.cluster === injector.cluster && o.metadata.namespace === service.namespace;
    const unanswered = (list: BackendList) =>
      listUnanswered(list, injector.cluster, service.namespace);
    const judged = (serving: InjectorServing): NamespaceInjector => ({ ...injector, serving });

    const servicesUnanswered = unanswered(services);
    if (servicesUnanswered) return judged(servicesUnanswered);
    const svc = services!.items.find(s => here(s) && s.metadata.name === service.name);
    const selector: Record<string, string> | undefined = svc?.jsonData?.spec?.selector;
    if (!selector || Object.keys(selector).length === 0) return judged('unknown');

    const deploymentsUnanswered = unanswered(deployments);
    if (deploymentsUnanswered) return judged(deploymentsUnanswered);
    const behind = deployments!.items.filter(
      d =>
        here(d) &&
        selectorMatches({ matchLabels: selector }, d.jsonData?.spec?.template?.metadata?.labels)
    );
    if (behind.length === 0) return judged('unknown');

    // An EndpointSlice names a Service port by its name, `""` for a lone
    // unnamed one. Without that port the API server cannot resolve the call
    // at all, so not even an available istiod answers it: a misconfiguration
    // this does not try to word.
    const port = ((svc!.jsonData?.spec?.ports ?? []) as { name?: string; port?: number }[]).find(
      p => p?.port === service.port
    );
    if (!port) return judged('unknown');
    const running = behind.filter(isRunningIstiod);
    if (running.some(istiodAnswers)) return judged('served');
    const slicesUnanswered = unanswered(endpointSlices);
    if (slicesUnanswered) return judged(slicesUnanswered);
    const endpoints = endpointSlices!.items
      .filter(
        s =>
          here(s) &&
          s.metadata.labels?.[SERVICE_NAME_LABEL] === service.name &&
          ((s.jsonData?.ports ?? []) as { name?: string }[]).some(
            p => (p?.name ?? '') === (port.name ?? '')
          )
      )
      .flatMap(
        s =>
          (s.jsonData?.endpoints ?? []) as {
            conditions?: { ready?: boolean; serving?: boolean; terminating?: boolean };
          }[]
      );
    // A ready endpoint answers the call: a Pod outside these Deployments,
    // or one whose readiness the Deployment status has not caught up with.
    // Unready endpoints with every istiod scaled to zero may still become
    // ready, so neither way is claimed; a running istiod with no ready Pod
    // is the one they belong to, and the call fails until it recovers. The
    // API server calls the Service's ClusterIP, or with aggregator routing
    // a ready endpoint (`ResolveEndpoint`, k8s.io/apiserver
    // pkg/util/proxy/proxy.go), so with none ready the call fails. Measured
    // on Kubernetes 1.37.0, every Pod in CrashLoopBackOff: Pod creation in
    // the namespace failed with `failed calling webhook`, by a timeout or a
    // refused connection.
    if (endpoints.some(e => e?.conditions?.ready !== false)) return judged('served');
    if (endpoints.length > 0 && running.length === 0) return judged('unknown');
    // A deleted or evicted Pod still serves while it terminates: kube-proxy
    // sends a ClusterIP to such an endpoint when none is ready
    // (pkg/proxy/topology.go), and after SIGTERM istiod may keep its
    // webhook port open for up to `shutdownDuration` (10s by default,
    // pilot/cmd/pilot-discovery/app/cmd.go) while it drains
    // (pilot/pkg/bootstrap/server.go). The call may still be answered, or
    // fail where it goes to a ready endpoint only, so it is not known.
    if (
      endpoints.some(e => e?.conditions?.serving === true && e?.conditions?.terminating === true)
    ) {
      return judged('inconclusive');
    }
    const name = (d: BackendObject) => `${service.namespace}/${d.metadata.name}`;
    // One scaled to zero with Pods left that are not ready counts as scaled
    // to zero: that is what it is meant to be.
    const unavailable = running.flatMap(d => {
      const why = istiodUnavailable(d);
      return why ? [{ istiod: name(d), ...why }] : [];
    });
    return {
      ...injector,
      serving: 'stopped',
      stoppedIstiods: behind.map(name).sort(),
      ...(unavailable.length > 0
        ? { unavailableIstiods: unavailable.sort((a, b) => a.istiod.localeCompare(b.istiod)) }
        : {}),
    };
  });
}

/**
 * `pending` or `unreadable` when the list cannot answer for this cluster
 * and namespace: it has not answered there yet, or it failed there.
 */
function listUnanswered(
  list: BackendList,
  cluster: string | undefined,
  namespace: string
): 'pending' | 'unreadable' | undefined {
  if (!list) return 'pending';
  const failed = list.failures.some(
    f => (!f.cluster || f.cluster === cluster) && (!f.namespace || f.namespace === namespace)
  );
  if (failed) return 'unreadable';
  return list.answeredClusters && cluster !== undefined && !list.answeredClusters.includes(cluster)
    ? 'pending'
    : undefined;
}

/**
 * Where to list the Pods of the istiods that run but are not available
 * (`unavailableIstiods`) for `withIstiodPodReasons`: their namespaces,
 * sorted, and a `labelSelector` of the `matchLabels` their Deployments'
 * selectors share (`app=istiod` for the chart's revisions), so the list
 * leaves out ztunnel, istio-cni and gateways there. Undefined when they
 * share none; each Deployment's own selector still decides which Pods
 * are its.
 */
export function unavailableIstiodPods(
  injectors: NamespaceInjector[],
  deployments: BackendList
): { namespaces: string[]; labelSelector?: string } {
  const down = injectors.filter(
    injector => injector.service && injector.unavailableIstiods?.length
  );
  const namespaces = [...new Set(down.map(injector => injector.service!.namespace))].sort();
  const selectors = down.flatMap(injector =>
    injector.unavailableIstiods!.map(
      u =>
        istiodDeploymentOf(injector, u, deployments)?.jsonData?.spec?.selector?.matchLabels as
          | Record<string, string>
          | undefined
    )
  );
  if (selectors.length === 0 || selectors.some(labels => !labels)) return { namespaces };
  const shared = Object.entries(selectors[0]!)
    .filter(([key, value]) => selectors.every(labels => labels![key] === value))
    .sort(([a], [b]) => a.localeCompare(b));
  return shared.length > 0
    ? { namespaces, labelSelector: shared.map(([key, value]) => `${key}=${value}`).join(',') }
    : { namespaces };
}

/** The Deployment of a stopped istiod, from its injector's cluster and Service namespace. */
function istiodDeploymentOf(
  injector: NamespaceInjector,
  unavailable: UnavailableIstiod,
  deployments: BackendList
): BackendObject | undefined {
  const namespace = injector.service?.namespace;
  return deployments?.items.find(
    d =>
      d.cluster === injector.cluster &&
      d.metadata.namespace === namespace &&
      `${namespace}/${d.metadata.name}` === unavailable.istiod
  );
}

/**
 * Replaces the Deployment's reason of each istiod that is not available
 * with what its Pods say (`istiodPodReasons`), where the Pods of its
 * cluster and namespace were listed. A Deployment that cannot create Pods
 * (`ReplicaFailure`, e.g. `FailedCreate` over a quota) keeps that reason
 * after the Pods'. Where the Pods were not listed, or none of them says,
 * the Deployment's reason stays.
 */
export function withIstiodPodReasons(
  injectors: NamespaceInjector[],
  deployments: BackendList,
  pods: BackendList
): NamespaceInjector[] {
  return injectors.map(injector => {
    const { service, unavailableIstiods } = injector;
    if (!service || !unavailableIstiods?.length || !deployments) return injector;
    if (listUnanswered(pods, injector.cluster, service.namespace)) return injector;
    const podsHere = pods!.items.filter(
      pod => pod.cluster === injector.cluster && pod.metadata.namespace === service.namespace
    );
    return {
      ...injector,
      unavailableIstiods: unavailableIstiods.map(u => {
        const deployment = istiodDeploymentOf(injector, u, deployments);
        if (!deployment) return u;
        const fromPods = istiodPodReasons(
          podsHere,
          deployment.metadata.name,
          deployment.jsonData?.spec?.selector
        );
        if (fromPods.length === 0) return u;
        const failure = (
          (deployment.jsonData?.status?.conditions ?? []) as {
            type?: string;
            status?: string;
            reason?: string;
          }[]
        ).find(c => c?.type === 'ReplicaFailure' && c.status === 'True')?.reason;
        return {
          ...u,
          reason: [...new Set([...fromPods, ...(failure ? [failure] : [])])].join(', '),
        };
      }),
    };
  });
}

interface ContainerStatus {
  ready?: boolean;
  restartCount?: number;
  state?: {
    waiting?: { reason?: string };
    running?: object;
    terminated?: { reason?: string; exitCode?: number };
  };
  lastState?: { terminated?: { reason?: string } };
}

/**
 * Why an istiod's Pods are not ready, as the Pods say. For each Pod, the
 * first container that is not ready, init containers first and named
 * `Init:<reason>` as Headlamp and `kubectl get pods` name them: its
 * waiting reason (`CrashLoopBackOff`, `ImagePullBackOff`,
 * `CreateContainerConfigError`), or the reason it exited (`Error`,
 * `OOMKilled`), or, running again after a restart, the reason it last
 * exited, marked `(last exit)` since that may be long past. Measured on
 * Kubernetes 1.37.0, a container that keeps exiting is `terminated` with
 * `Error` for its first back-offs, `waiting` with `CrashLoopBackOff`
 * later, and runs for a moment in between. Otherwise the reason the Pod
 * is not scheduled (`Unschedulable`, where `kubectl` shows the phase,
 * `Pending`).
 *
 * The Pods are those of the Deployment named `deployment`: its `selector`
 * picks them, and their controlling ReplicaSet is the Deployment's, named
 * `<deployment>-<pod-template-hash>` by the Deployment controller; another
 * Pod with the same labels, such as a Job's, is not counted. Finished and
 * terminating ones are left out. During a rollout the old and new Pods can
 * differ (`CrashLoopBackOff, ErrImagePull`), so each reason is named once,
 * in the order of the Pods' names. Empty when none says, as for a
 * container that runs, has not restarted and fails its readiness probe.
 */
export function istiodPodReasons(
  pods: BackendObject[],
  deployment: string,
  selector: LabelSelector | null | undefined
): string[] {
  // A Deployment always has a selector; without one, no Pod is known to be its.
  if (!selector) return [];
  const owned = (pod: BackendObject) => {
    const hash = pod.metadata.labels?.['pod-template-hash'];
    const owner = (
      (pod.jsonData?.metadata?.ownerReferences ?? []) as {
        kind?: string;
        name?: string;
        controller?: boolean;
      }[]
    ).find(o => o?.controller);
    return !!hash && owner?.kind === 'ReplicaSet' && owner.name === `${deployment}-${hash}`;
  };
  const live = pods
    .filter(pod => selectorMatches(selector, pod.metadata.labels) && owned(pod))
    .filter(pod => !pod.jsonData?.metadata?.deletionTimestamp && !podFinished(pod))
    .sort((a, b) => a.metadata.name.localeCompare(b.metadata.name));
  const reasons = live.map(pod => {
    const status = pod.jsonData?.status ?? {};
    const inits = (status.initContainerStatuses ?? []) as ContainerStatus[];
    const why = (c: ContainerStatus): string | undefined => {
      if (c?.ready === true) return undefined;
      const now = c?.state?.waiting?.reason ?? c?.state?.terminated?.reason;
      if (now) return now;
      const last =
        c?.state?.running && (c.restartCount ?? 0) > 0
          ? c.lastState?.terminated?.reason
          : undefined;
      return last ? `${last} (last exit)` : undefined;
    };
    // An init container that exited 0 is done, not failing.
    const init = inits
      .filter(c => c?.state?.terminated?.exitCode !== 0)
      .map(why)
      .find(Boolean);
    if (init) return `Init:${init}`;
    const container = ((status.containerStatuses ?? []) as ContainerStatus[])
      .map(why)
      .find(Boolean);
    if (container) return container;
    return (
      (status.conditions ?? []) as { type?: string; status?: string; reason?: string }[]
    ).find(c => c?.type === 'PodScheduled' && c.status === 'False' && c.reason)?.reason;
  });
  return [...new Set(reasons.filter((r): r is string => !!r))];
}

/** How stopped istiods are down: all scaled to zero, all not available, or some of each. */
export type StoppedHow = 'scaled-to-zero' | 'unavailable' | 'mixed';

export function stoppedHow(istiods: string[], unavailable: UnavailableIstiod[] = []): StoppedHow {
  const down = istiods.map(istiod => unavailable.some(u => u.istiod === istiod));
  if (!down.some(Boolean)) return 'scaled-to-zero';
  return down.every(Boolean) ? 'unavailable' : 'mixed';
}

/** `StoppedHow` in words, after `is` or `are`. */
export function stoppedHowText(how: StoppedHow): string {
  switch (how) {
    case 'scaled-to-zero':
      return 'scaled to zero';
    case 'unavailable':
      return 'not available';
    default:
      return 'scaled to zero or not available';
  }
}

/**
 * `count` stopped istiods without their names, as a noun phrase:
 * `an istiod scaled to zero`, `istiods that are not available`.
 */
export function stoppedIstiodsNoun(how: StoppedHow, count: number): string {
  const one = count === 1;
  const noun = one ? 'an istiod' : 'istiods';
  return how === 'scaled-to-zero'
    ? `${noun} scaled to zero`
    : `${noun} that ${one ? 'is' : 'are'} ${stoppedHowText(how)}`;
}

/** Stopped istiods that are down the same way. */
export interface StoppedIstiodGroup {
  istiods: string[];
  /** Meant to run with no ready Pod (`istiodUnavailable`); otherwise scaled to zero. */
  unavailable: boolean;
  /** With `unavailable`, the Deployment's reason (`istiodUnavailable`), when it gives one. */
  reason?: string;
}

/**
 * The stopped istiods grouped by how they are down: those scaled to zero
 * first, then those not available by reason, each group sorted.
 */
export function stoppedIstiodGroups(
  istiods: string[],
  unavailable: UnavailableIstiod[] = []
): StoppedIstiodGroup[] {
  const groups: StoppedIstiodGroup[] = [];
  for (const istiod of [...new Set(istiods)].sort()) {
    const down = unavailable.find(u => u.istiod === istiod);
    const group = groups.find(g => g.unavailable === !!down && g.reason === down?.reason);
    if (group) group.istiods.push(istiod);
    else
      groups.push({
        istiods: [istiod],
        unavailable: !!down,
        ...(down?.reason ? { reason: down.reason } : {}),
      });
  }
  return groups.sort(
    (a, b) =>
      Number(a.unavailable) - Number(b.unavailable) ||
      (a.reason ?? '').localeCompare(b.reason ?? '')
  );
}

/**
 * A group's state in words: `scaled to zero`, or `not available (<reason>)`,
 * where an istiod not available has no ready Pod, which stands in for a
 * reason the Deployment does not give.
 */
export function stoppedGroupText(group: StoppedIstiodGroup): string {
  if (!group.unavailable) return 'scaled to zero';
  return `not available (${group.reason ?? 'no Pod ready'})`;
}

/**
 * Each group as the text before its names, the names, and the text after,
 * so a page can set the names apart: the pieces of `stoppedIstiodsText`.
 */
export function stoppedIstiodsParts(
  groups: StoppedIstiodGroup[]
): { before: string; istiods: string; after: string }[] {
  return groups.map((group, i) => ({
    before: groupSeparator(i, groups.length),
    istiods: group.istiods.join(', '),
    after: `, which ${group.istiods.length === 1 ? 'is' : 'are'} ${stoppedGroupText(group)}`,
  }));
}

/**
 * The groups as a clause: `a, b, which are scaled to zero, and c, which is
 * not available (MinimumReplicasUnavailable)`.
 */
export function stoppedIstiodsText(groups: StoppedIstiodGroup[]): string {
  return stoppedIstiodsParts(groups)
    .map(part => part.before + part.istiods + part.after)
    .join('');
}

/**
 * What comes before group `i` of `count`: `, and ` between two, and
 * semicolons between more, whose names already hold commas.
 */
export function groupSeparator(i: number, count: number): string {
  if (i === 0) return '';
  if (count === 2) return ', and ';
  return i === count - 1 ? '; and ' : '; ';
}

/**
 * What becomes of the sidecars connected to the stopped istiods, as a
 * clause. One scaled to zero has no Pod to push configuration; one not
 * available may still push from a Pod that only fails its readiness probe.
 */
export function stoppedUpdatesClause(how: StoppedHow, count: number): string {
  return `the sidecars connected to ${count === 1 ? 'that istiod' : 'those istiods'} ${
    how === 'scaled-to-zero' ? 'get' : 'may get'
  } no configuration updates`;
}

/** Webhooks by their configurations, sorted, and how many they are. */
export interface InjectorWebhooks {
  configurations: string[];
  webhooks: number;
}

/**
 * What to do about the stopped istiods, as a sentence: scale them up,
 * or check why none of their Pods is ready; or relabel the namespace.
 * With `beside`, the other injectors that select the namespace and whose
 * istiod is available (`injectorBeside`): widening their `objectSelector`
 * instead, since relabelling can drop them too. With `rejecting` as well,
 * the stopped injectors that reject pods (`injectorRejecting`), which
 * keep rejecting until their webhooks are removed, once the others are
 * called for those pods. In pieces, the webhook
 * configurations marked `names`, so a page can set them apart.
 */
export function stoppedRemedyParts(
  how: StoppedHow,
  count: number,
  beside?: InjectorWebhooks,
  rejecting?: InjectorWebhooks
): { text: string; names?: boolean }[] {
  const one = count === 1;
  const fix = {
    'scaled-to-zero': `Scale ${one ? 'it' : 'them'} up`,
    unavailable: `Check ${
      one ? "its Deployment's" : "their Deployments'"
    } events and pods to see why no pod is ready`,
    mixed: 'Scale up or repair them',
  }[how];
  if (!beside?.configurations.length) {
    return [{ text: `${fix}, or relabel the namespace for a revision whose istiod is available.` }];
  }
  const widen = `widen ${
    beside.webhooks === 1 ? "the other injector's" : "another injector's"
  } objectSelector (in `;
  const besideNames = { text: orList(beside.configurations), names: true };
  if (!rejecting?.configurations.length) {
    return [{ text: `${fix}, or ${widen}` }, besideNames, { text: ') to those pods.' }];
  }
  // Widening first: removed first, the webhook would let the pods a
  // controller keeps retrying start without a sidecar in between.
  return [
    { text: `${fix}, or ${widen}` },
    besideNames,
    {
      text: `) to those pods, then remove ${
        rejecting.webhooks === 1
          ? "the stopped injector's webhook"
          : "the stopped injectors' webhooks"
      } (in `,
    },
    { text: andList(rejecting.configurations), names: true },
    { text: ').' },
  ];
}

/** `a`, `a or b`, `a, b, or c`. */
function orList(items: string[]): string {
  return joinList(items, 'or');
}

/** `a`, `a and b`, `a, b, and c`. */
function andList(items: string[]): string {
  return joinList(items, 'and');
}

function joinList(items: string[], word: string): string {
  if (items.length <= 2) return items.join(` ${word} `);
  return `${items.slice(0, -1).join(', ')}, ${word} ${items[items.length - 1]}`;
}

/**
 * The failed scopes of a `useList()` result, from its errors, which Headlamp
 * tags with the cluster and namespace they came from.
 */
export function backendFailures(errors: unknown[]): { cluster?: string; namespace?: string }[] {
  return (errors.filter(Boolean) as { cluster?: string; namespace?: string }[]).map(error => ({
    ...(error.cluster ? { cluster: error.cluster } : {}),
    ...(error.namespace ? { namespace: error.namespace } : {}),
  }));
}

/**
 * The namespaces the injectors' Services live in, sorted: where the Services
 * and Deployments behind them are listed.
 */
export function injectorServiceNamespaces(injectors: NamespaceInjector[]): string[] {
  return [
    ...new Set(injectors.map(injector => injector.service?.namespace ?? '').filter(Boolean)),
  ].sort();
}

export interface InjectorState {
  /** The webhook list has not answered yet. */
  loading: boolean;
  injectors: NamespaceInjector[];
  /** Clusters whose webhook list failed (403, 5xx). */
  unreadableClusters?: string[];
  /** A failure that names no cluster, so no cluster's list can be trusted. */
  unreadable?: boolean;
}

/**
 * Which clusters' webhook lists failed, from a `useList()` result's errors.
 * A 404 cannot happen for this core API and is ignored like elsewhere.
 */
export function failedClusters(errors: unknown[]): { clusters: string[]; unattributed: boolean } {
  const failed = errors.filter(error => error && (error as { status?: number }).status !== 404) as {
    cluster?: string;
  }[];
  return {
    clusters: [...new Set(failed.map(error => error.cluster).filter((c): c is string => !!c))],
    unattributed: failed.some(error => !error.cluster),
  };
}

/**
 * - `unchecked`: no webhook data yet, so the labels are all there is.
 * - `unverified`: this cluster's webhooks could not be read, usually because
 *   listing MutatingWebhookConfigurations is not permitted.
 * - `selected` / `not-selected`: an injector does or does not select the
 *   labels. A list that answered with no Istio injector at all is
 *   `not-selected`: nothing there will inject.
 * - `stopped`: an injector that selects the labels has only istiods scaled to
 *   zero behind it and fails closed (`failurePolicy: Fail`), so the API
 *   server rejects the new Pods it is called for. The API server calls every
 *   webhook that selects the namespace, so one such injector is enough.
 * - `skipped`: every injector that selects the labels is stopped and fails
 *   open (`failurePolicy: Ignore`), so new Pods start without a sidecar.
 */
export type InjectionCheck =
  | 'unchecked'
  | 'unverified'
  | 'selected'
  | 'not-selected'
  | 'stopped'
  | 'skipped';

/** The injectors of this cluster that select the labels. */
export function selectingInjectors(
  labels: Record<string, string> | null | undefined,
  cluster: string | undefined,
  state: InjectorState | null | undefined
): NamespaceInjector[] {
  return (state?.injectors ?? []).filter(
    injector => injector.cluster === cluster && selectorMatches(injector.namespaceSelector, labels)
  );
}

/** A selecting injector whose call fails and rejects the Pods it is called for. */
export function rejectsPods(injector: NamespaceInjector): boolean {
  return injector.serving === 'stopped' && injector.failurePolicy !== 'Ignore';
}

/**
 * Which new Pods the rejecting injectors are called for, from their
 * `objectSelector`: `all`, or the union of every Pod not labelled
 * `sidecar.istio.io/inject=false` (`optOut`, the chart's selector) and the
 * Pods the other selectors match, written as `kubectl` writes them.
 */
export type RejectedPods = 'all' | { optOut: boolean; selectors: string[] };

export function rejectedPods(injectors: NamespaceInjector[]): RejectedPods {
  const selectors = injectors.map(injector => injector.objectSelector);
  if (selectors.some(isEmptySelector)) return 'all';
  return {
    optOut: selectors.some(isOptOutSelector),
    selectors: [
      ...new Set(
        selectors
          .filter(selector => !isOptOutSelector(selector))
          .map(selector => selectorText(selector!))
      ),
    ],
  };
}

/**
 * Of the injectors that select a namespace, none rejecting Pods, the
 * stopped ones that a working injector may not stand in for: their new
 * Pods may start without a sidecar. A working injector stands in for one
 * when it is called for every Pod, every Pod not opted out (the chart's),
 * or the same `objectSelector`; which Pods other selectors share is not
 * worked out.
 */
export function stoppedInjectorsLeftOpen(selecting: NamespaceInjector[]): NamespaceInjector[] {
  const working = selecting.filter(injector => injector.serving !== 'stopped');
  const standsIn = (w: NamespaceInjector, stopped: NamespaceInjector) =>
    isEmptySelector(w.objectSelector) ||
    isOptOutSelector(w.objectSelector) ||
    (!isEmptySelector(stopped.objectSelector) &&
      selectorText(w.objectSelector!) === selectorText(stopped.objectSelector!));
  return working.length === 0
    ? []
    : selecting.filter(
        injector => injector.serving === 'stopped' && !working.some(w => standsIn(w, injector))
      );
}

function isEmptySelector(selector: LabelSelector | null | undefined): boolean {
  return (
    !selector ||
    (Object.keys(selector.matchLabels ?? {}).length === 0 &&
      (selector.matchExpressions ?? []).length === 0)
  );
}

/** The chart's: every Pod but those labelled `sidecar.istio.io/inject=false`. */
function isOptOutSelector(selector: LabelSelector | null | undefined): boolean {
  const expressions = selector?.matchExpressions ?? [];
  return (
    Object.keys(selector?.matchLabels ?? {}).length === 0 &&
    expressions.length === 1 &&
    expressions[0].key === OPT_OUT_KEY &&
    expressions[0].operator === 'NotIn' &&
    (expressions[0].values ?? []).length === 1 &&
    expressions[0].values![0] === 'false'
  );
}

/** A label selector as `kubectl` writes it: `a=b, c in (d,e), !f`. */
export function selectorText(selector: LabelSelector): string {
  return [
    ...Object.entries(selector.matchLabels ?? {}).map(([key, value]) => `${key}=${value}`),
    ...(selector.matchExpressions ?? []).map(({ key, operator, values = [] }) => {
      switch (operator) {
        case 'In':
          return `${key} in (${values.join(',')})`;
        case 'NotIn':
          return `${key} notin (${values.join(',')})`;
        case 'Exists':
          return key;
        case 'DoesNotExist':
          return `!${key}`;
        default:
          return `${key} ${operator} (${values.join(',')})`;
      }
    }),
  ].join(', ');
}

/**
 * Whether the injectors called for a Pod leave its fate open because the
 * istiod behind one could not be read (`unreadable`) or may not answer
 * (`inconclusive`): one that fails closed may reject the Pod, and one that
 * fails open matters only when no other is left to inject it. A check
 * still `pending` keeps the selectors' verdict.
 */
export function injectorsUnconfirmed(injectors: NamespaceInjector[]): boolean {
  const open = (injector: NamespaceInjector) =>
    injector.serving === 'unreadable' || injector.serving === 'inconclusive';
  const unconfirmed = injectors.filter(open);
  if (unconfirmed.some(injector => injector.failurePolicy !== 'Ignore')) return true;
  return (
    unconfirmed.length > 0 &&
    injectors.every(injector => injector.serving === 'stopped' || open(injector))
  );
}

/**
 * The injectors called for a Pod: those that select its namespace and
 * whose `objectSelector` matches its labels. `podInjection` judges from
 * these, and its reasons name their istiods.
 */
export function calledInjectors(
  namespaceLabels: Record<string, string> | null | undefined,
  podLabels: Record<string, string> | null | undefined,
  cluster: string | undefined,
  state: InjectorState | null | undefined
): NamespaceInjector[] {
  return selectingInjectors(namespaceLabels, cluster, state).filter(injector =>
    selectorMatches(injector.objectSelector, podLabels)
  );
}

/**
 * What the selecting injectors do to a new Pod with these labels, where
 * their `objectSelector` or a stopped istiod decides it:
 * - `rejected`: a stopped injector that fails closed is called for it.
 * - `unchecked`: none of those, but the istiod behind one called for it
 *   could not be read (`injectorsUnconfirmed`).
 * - `uninjected`: every injector called for it is stopped and fails open.
 * - `not-called`: injectors select the namespace, but no `objectSelector`
 *   matches the Pod, so it starts without a sidecar.
 * Undefined when an injector that works, or is still being checked, is
 * called for it, when a `rev.object.` webhook, which is not read, takes it,
 * or when no injector of its cluster selects the namespace
 * or the list is loading.
 */
export type PodInjection = 'rejected' | 'unchecked' | 'uninjected' | 'not-called';

export function podInjection(
  namespaceLabels: Record<string, string> | null | undefined,
  podLabels: Record<string, string> | null | undefined,
  cluster: string | undefined,
  state: InjectorState | null | undefined
): PodInjection | undefined {
  if (!state || state.loading) return undefined;
  const selecting = selectingInjectors(namespaceLabels, cluster, state);
  const called = calledInjectors(namespaceLabels, podLabels, cluster, state);
  if (called.some(rejectsPods)) return 'rejected';
  if (injectorsUnconfirmed(called)) return 'unchecked';
  if (called.some(injector => injector.serving !== 'stopped')) return undefined;
  if (called.length > 0) return 'uninjected';
  if (selecting.length === 0) return undefined;
  // In a namespace with neither injection label, a Pod labelled istio.io/rev
  // and not opted out goes to that revision's `rev.object.` webhook, which is
  // not read.
  const own = podLabels ?? {};
  const unlabelled =
    namespaceLabels?.[SIDECAR_INJECTION] === undefined && namespaceLabels?.[REVISION] === undefined;
  if (unlabelled && own[REVISION] !== undefined && own[OPT_OUT_KEY] !== 'false') return undefined;
  return 'not-called';
}

/**
 * The namespace's verdict, for new Pods in general: the injectors'
 * `objectSelector` is not applied, since it depends on each Pod's labels;
 * `rejectedPods` says which Pods a `stopped` verdict holds for.
 */
export function injectionCheck(
  labels: Record<string, string> | null | undefined,
  cluster: string | undefined,
  state: InjectorState | null | undefined
): InjectionCheck {
  if (!state || state.loading) return 'unchecked';
  const selecting = selectingInjectors(labels, cluster, state);
  if (selecting.some(rejectsPods)) return 'stopped';
  if (selecting.length > 0 && selecting.every(injector => injector.serving === 'stopped')) {
    return 'skipped';
  }
  if (selecting.length > 0) return 'selected';
  const failed =
    state.unreadable || (cluster !== undefined && state.unreadableClusters?.includes(cluster));
  return failed ? 'unverified' : 'not-selected';
}

/**
 * Which label would get a namespace injected, for advice on one that is not
 * in the mesh: `loading` until the webhooks and the istiods behind them are
 * read, `unverified` when they could not be.
 */
export type SidecarEnrolment =
  | { state: 'loading' }
  | { state: 'unverified' }
  | {
      state: 'known';
      /** Labels to set; none with `removeInjection` alone. */
      labels: string[];
      /** `istio-injection` has to go first: the revision webhooks require it absent. */
      removeInjection: boolean;
    };

const REVISION_TAG_CONFIGURATION = 'istio-revision-tag-';

/**
 * The labels that, set over the namespace's own, an injector selects with a
 * serving istiod confirmed behind it, while every other injector selecting
 * them is served too or fails open: never one whose istiod is stopped or
 * cannot be told, which may reject or skip the Pods it is called for.
 *
 * A namespace already labelled `istio.io/rev` but kept out by another
 * `istio-injection` value only has to lose that. Otherwise
 * `istio-injection=enabled` comes first, then the `istio.io/rev` values the
 * webhooks select: `default` alone if it works, else the revision tags
 * (configurations `istio-revision-tag-*`), else every revision.
 */
export function sidecarEnrolment(
  labels: Record<string, string> | null | undefined,
  cluster: string | undefined,
  state: InjectorState | null | undefined
): SidecarEnrolment {
  if (!state || state.loading) return { state: 'loading' };
  if (state.unreadable || (cluster !== undefined && state.unreadableClusters?.includes(cluster))) {
    return { state: 'unverified' };
  }
  const mine = state.injectors.filter(injector => injector.cluster === cluster);
  if (mine.some(injector => injector.serving === 'pending')) return { state: 'loading' };

  // A label is offered only when an istiod is seen serving it and no other
  // injector it calls could reject the Pod: one whose Service, Deployment or
  // port is missing (`unknown`) may fail closed. Selected but not confirmed,
  // with nothing else to offer, is said instead.
  let unconfirmed = false;
  const works = (next: Record<string, string>) => {
    if (injectionCheck(next, cluster, state) !== 'selected') return false;
    const selecting = selectingInjectors(next, cluster, state);
    const confirmed =
      selecting.some(injector => injector.serving === 'served') &&
      selecting.every(
        injector => injector.serving === 'served' || injector.failurePolicy === 'Ignore'
      );
    if (confirmed) return true;
    unconfirmed = true;
    return false;
  };
  const own = labels ?? {};
  const withoutInjection = { ...own };
  delete withoutInjection[SIDECAR_INJECTION];
  const known = (labels: string[], removeInjection = false): SidecarEnrolment => ({
    state: 'known',
    labels,
    removeInjection,
  });

  if (own[REVISION] !== undefined && own[SIDECAR_INJECTION] !== undefined) {
    if (works(withoutInjection)) return known([], true);
  }
  if (works({ ...own, [SIDECAR_INJECTION]: 'enabled' })) {
    return known([`${SIDECAR_INJECTION}=enabled`]);
  }

  // The istio.io/rev values a webhook selects, by label or by `In`.
  const named = (injector: NamespaceInjector) => {
    const selector = injector.namespaceSelector;
    const byLabel = selector?.matchLabels?.[REVISION];
    return [
      ...(byLabel !== undefined ? [byLabel] : []),
      ...(selector?.matchExpressions ?? [])
        .filter(({ key, operator }) => key === REVISION && operator === 'In')
        .flatMap(({ values }) => values ?? []),
    ];
  };
  const tags = new Set(
    mine
      .filter(injector => injector.configuration.startsWith(REVISION_TAG_CONFIGURATION))
      .flatMap(named)
  );
  const revisions = [...new Set(mine.flatMap(named))]
    .filter(revision => works({ ...withoutInjection, [REVISION]: revision }))
    .sort();
  const chosen = revisions.includes('default')
    ? ['default']
    : revisions.some(revision => tags.has(revision))
    ? revisions.filter(revision => tags.has(revision))
    : revisions;
  if (chosen.length === 0 && unconfirmed) return { state: 'unverified' };
  return known(
    chosen.map(revision => `${REVISION}=${revision}`),
    chosen.length > 0 && own[SIDECAR_INJECTION] !== undefined
  );
}
