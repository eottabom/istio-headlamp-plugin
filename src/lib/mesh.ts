import { KubeObject } from '@kinvolk/headlamp-plugin/lib/k8s/cluster';
import {
  calledInjectors,
  injectionCheck,
  InjectorState,
  injectorsUnconfirmed,
  InjectorWebhooks,
  LabelSelector,
  NamespaceInjector,
  PodInjection,
  podInjection,
  RejectedPods,
  rejectedPods,
  rejectsPods,
  selectingInjectors,
  selectorMatches,
  stoppedHow,
  stoppedHowText,
  stoppedInjectorsLeftOpen,
  stoppedIstiodGroups,
  stoppedIstiodsNoun,
  stoppedIstiodsText,
  UnavailableIstiod,
} from './injectionParse';
import {
  AMBIENT_REDIRECTION,
  APP_NAME,
  DATAPLANE_MODE,
  GATEWAY_MANAGED,
  PART_OF,
  PROXY_CONTAINER,
  REVISION,
  SIDECAR_INJECT_ANNOTATION,
  SIDECAR_INJECTION,
  USE_WAYPOINT,
  USE_WAYPOINT_NAMESPACE,
  WAYPOINT_CONTROLLER_LABEL,
} from './labels';
import { podFinished, podNotStarted } from './podPhase';
import type { ZtunnelPresence } from './ztunnelPresence';

export type MeshMode = 'ambient' | 'sidecar' | 'infra' | 'out-of-mesh' | 'unknown';

/**
 * What the badge says beside the mode, at most one per state:
 * - `ambient-pending`: istio-cni redirected the pod to ztunnel but no ztunnel
 *   has accepted it yet, so its connections fail.
 * - `not-captured`: the pod is meant for ambient but istio-cni has not marked
 *   it, so ztunnel does not capture it. On a workload, also a mix of pending
 *   and unmarked pods.
 * - `no-ztunnel`: istio-cni redirected the pod to ztunnel, but no ztunnel
 *   DaemonSet was found in the cluster or it reports no ready Pod; removing
 *   ztunnel leaves the redirection in place.
 * - `not-started`: the pod is still waiting for its IP, so no data plane has
 *   taken it and istio-cni has had no chance to mark it. On a workload, every
 *   pod is.
 * - `finished`: the pod has finished and no longer runs.
 */
export type MeshNote =
  | 'ambient-pending'
  | 'not-captured'
  | 'no-ztunnel'
  | 'not-started'
  | 'finished';

export interface MeshState {
  mode: MeshMode;
  /** Short human-readable reason, shown in tooltips. */
  reason: string;
  /** Istio revision, when the namespace or workload pins one. */
  revision?: string;
  note?: MeshNote;
  /** `2/3` when only some of a workload's pods are in this mode. */
  share?: string;
  /**
   * The labels ask for injection but no injector webhook could be read to
   * confirm one selects the namespace.
   */
  injectorUnverified?: boolean;
  /**
   * The labels ask for injection and the injector webhooks were read, but none
   * selects the namespace: the revision its label names is not installed.
   */
  injectorMissing?: boolean;
  /**
   * The labels ask for injection and an injector selects the namespace, but
   * every istiod behind it is scaled to zero or has no ready Pod.
   * Lists those istiods, `namespace/name`; `injectorEffect` says what
   * happens to new pods.
   */
  injectorStopped?: string[];
  /**
   * Of `injectorStopped`, those meant to run with no ready Pod, with the
   * Deployment's reason; the others are scaled to zero.
   */
  injectorUnavailable?: UnavailableIstiod[];
  /**
   * With `injectorStopped`, what happens to new pods, as a clause: which ones
   * are rejected, or that they start without a sidecar.
   */
  injectorEffect?: string;
  /** With `injectorStopped`, how many injectors that select the namespace call those istiods. */
  injectorStoppedWebhooks?: number;
  /**
   * With `injectorStopped`, when other injectors that select the namespace
   * are served by an available istiod but their `objectSelector` may leave
   * out the pods the stopped ones are called for: their webhook
   * configurations, sorted, and how many webhooks they are.
   */
  injectorBeside?: InjectorWebhooks;
  /**
   * With `injectorBeside`, the stopped injectors that reject pods
   * (`failurePolicy: Fail`): they reject whatever the others would do, so
   * their webhooks have to go.
   */
  injectorRejecting?: InjectorWebhooks;
  /**
   * An injector selects the namespace, but whether an istiod is available behind it
   * could not be read for its cluster and namespace, so it may be one that
   * rejects new pods or leaves them without a sidecar.
   */
  injectorUnchecked?: boolean;
  /**
   * The namespace also carries `dataplane-mode=ambient`, ignored for new pods
   * because they get a sidecar. Pods without one can still be captured.
   */
  ambientIgnored?: boolean;
}

type Labels = Record<string, string> | undefined;

function labelsOf(obj: KubeObject | undefined | null): Labels {
  return obj?.metadata?.labels as Labels;
}

function annotationsOf(obj: KubeObject | undefined | null): Labels {
  return obj?.metadata?.annotations as Labels;
}

/**
 * Mesh state of a namespace, from its labels and, when given, the sidecar
 * injector webhooks that would have to select it.
 *
 * Both data plane labels can be present. Sidecar injection does not look at
 * the ambient label, and istio-cni leaves any pod with a sidecar out of
 * ambient, so new pods get a sidecar: while injection applies, the namespace
 * reads as sidecar and the reason says the ambient label is ignored. Pods
 * without a sidecar can still be captured by ztunnel; `podMeshState` says
 * whether istio-cni did.
 * `dataplane-mode=none` likewise only keeps pods out of ambient: with an
 * injection label as well, new pods still get a sidecar.
 */
export function namespaceMeshState(
  ns: KubeObject | undefined | null,
  injectors?: InjectorState | null
): MeshState {
  // A namespace we could not read is not a namespace without labels. Plenty of
  // accounts cannot list namespaces cluster-wide, and reporting those
  // workloads as out of the mesh is a confident answer drawn from nothing.
  if (!ns) {
    return { mode: 'unknown', reason: 'namespace not readable (still loading, or not permitted)' };
  }

  const labels = labelsOf(ns) ?? {};
  const dataplane = labels[DATAPLANE_MODE];
  const injection = labels[SIDECAR_INJECTION];
  const rev = labels[REVISION];

  // What the data plane label alone makes of the namespace, when injection
  // does not apply.
  const ambient: MeshState | undefined =
    dataplane === 'ambient'
      ? { mode: 'ambient', reason: `namespace labelled ${DATAPLANE_MODE}=ambient`, revision: rev }
      : dataplane === 'none'
      ? { mode: 'out-of-mesh', reason: `namespace labelled ${DATAPLANE_MODE}=none` }
      : undefined;

  // The revision webhooks require istio-injection to be absent, so any other
  // value, an empty one included, keeps istio.io/rev from selecting anything.
  if (injection !== undefined && injection !== 'enabled') {
    if (ambient) return ambient;
    const shown = `${SIDECAR_INJECTION}=${injection === '' ? '""' : injection}`;
    return {
      mode: 'out-of-mesh',
      reason: rev
        ? `namespace labelled ${shown}, which keeps ${REVISION}=${rev} from selecting a revision`
        : `namespace labelled ${shown}`,
    };
  }
  // `default` is a revision tag like any other, not "no revision": the
  // unrevisioned webhook and a `default` tag both select istio.io/rev=default.
  // Without either label only a webhook that injects every namespace without
  // them, the chart's `auto.` (enableNamespacesByDefault), puts the namespace
  // in the mesh; until the webhooks are read, the labels decide.
  const check = injectionCheck(labels, ns.cluster, injectors);
  const unlabelled = injection !== 'enabled' && !rev;
  if (unlabelled && check !== 'selected' && check !== 'stopped' && check !== 'skipped') {
    return ambient ?? { mode: 'out-of-mesh', reason: 'no Istio namespace labels' };
  }
  // The `object.` webhook read beside `auto.` only takes Pods that opt in.
  const byDefault = unlabelled
    ? [
        ...new Set(
          selectingInjectors(labels, ns.cluster, injectors)
            .map(i => i.webhook)
            .filter(webhook => !webhook.startsWith('object.'))
        ),
      ].sort()
    : [];

  // istio-injection=enabled takes precedence over istio.io/rev: the revision
  // webhooks require it absent, so the default revision serves the namespace,
  // as during a canary upgrade before the label is swapped.
  const byInjection = injection === 'enabled';
  const revision = byInjection && rev ? 'default' : rev;
  const reason =
    (unlabelled
      ? `no Istio namespace labels; ${
          byDefault.length === 1
            ? `sidecar injector webhook ${byDefault[0]} selects`
            : `sidecar injector webhooks ${byDefault.join(', ')} select`
        } namespaces without them${
          byDefault.some(webhook => webhook.startsWith('auto.'))
            ? ' (enableNamespacesByDefault)'
            : ''
        }`
      : byInjection
      ? `namespace labelled ${SIDECAR_INJECTION}=enabled` +
        (rev && rev !== 'default'
          ? `; ${REVISION}=${rev} is ignored while ${SIDECAR_INJECTION} is set`
          : '')
      : `namespace labelled ${REVISION}=${rev}`) +
    (dataplane === 'ambient'
      ? `; ${DATAPLANE_MODE}=ambient is ignored while sidecar injection applies`
      : dataplane === 'none'
      ? `; ${DATAPLANE_MODE}=none only keeps pods out of ambient`
      : '');
  // The labels only ask for injection; a webhook has to select the namespace.
  // A revision-only install with no `default` tag selects istio.io/rev=default
  // with nothing, and a revision that was removed selects nothing either.
  switch (check) {
    case 'not-selected':
      // With nothing to inject, the data plane label is the one that applies.
      if (ambient) return ambient;
      return {
        mode: 'out-of-mesh',
        reason: `${reason}, but no sidecar injector webhook selects this namespace`,
        revision,
        injectorMissing: true,
      };
    case 'stopped':
    case 'skipped': {
      // Existing pods keep their sidecars, so the namespace is still sidecar.
      const selecting = selectingInjectors(labels, ns.cluster, injectors);
      const rejecting = selecting.filter(rejectsPods);
      const calling = rejecting.length ? rejecting : selecting;
      const one = calling.length === 1;
      const beside = rejecting.length ? servedBeside(selecting) : undefined;
      return injectorDown(
        reason,
        revision,
        dataplane,
        calling,
        rejecting.length
          ? rejectedPodsClause(rejectedPods(rejecting), one)
          : `new pods start without a sidecar, as ${ignoresFailure(one)}`,
        beside,
        beside ? webhooksOf(rejecting) : undefined
      );
    }
    case 'unverified':
      return {
        mode: 'sidecar',
        reason: `${reason} (sidecar injector not verified)`,
        revision,
        injectorUnverified: true,
        ...(dataplane === 'ambient' ? { ambientIgnored: true } : {}),
      };
    default: {
      const selecting = selectingInjectors(labels, ns.cluster, injectors);
      // Whether an istiod runs behind a selecting injector could not be read
      // for its cluster and namespace, so it may be one that rejects pods,
      // or the only one there is.
      const unchecked = injectorsUnconfirmed(selecting);
      // Another injector works, but it may not be called for every pod a
      // stopped one that fails open is called for.
      const open = unchecked ? [] : stoppedInjectorsLeftOpen(selecting);
      if (open.length > 0) {
        const one = open.length === 1;
        const picked = rejectedPods(open);
        const shown = picked === 'all' ? [] : picked.selectors;
        return injectorDown(
          reason,
          revision,
          dataplane,
          open,
          `new pods ${
            shown.length
              ? `${one ? 'its objectSelector picks' : 'their objectSelectors pick'} (${shown.join(
                  '; '
                )}) and `
              : 'that '
          }no other sidecar injector is called for, if any, start without a sidecar, as ${ignoresFailure(
            one
          )}`,
          servedBeside(selecting)
        );
      }
      return {
        mode: 'sidecar',
        reason: unchecked
          ? `${reason} (whether a sidecar injector's istiod is available could not be checked)`
          : reason,
        revision,
        ...(unchecked ? { injectorUnchecked: true } : {}),
        ...(dataplane === 'ambient' ? { ambientIgnored: true } : {}),
      };
    }
  }
}

/**
 * Of the injectors that select a namespace, those whose istiod is
 * available, to widen in place of stopped ones. Only an injector known to
 * work is worth widening; one that could not be checked, or has no istiod
 * to check, may be down as well. Undefined when there is none.
 */
function servedBeside(selecting: NamespaceInjector[]): InjectorWebhooks | undefined {
  const served = selecting.filter(injector => injector.serving === 'served');
  return served.length > 0 ? webhooksOf(served) : undefined;
}

function webhooksOf(injectors: NamespaceInjector[]): InjectorWebhooks {
  return {
    configurations: [...new Set(injectors.map(injector => injector.configuration))].sort(),
    webhooks: injectors.length,
  };
}

/**
 * A sidecar namespace whose `calling` injectors call stopped istiods,
 * with `effect` on its new pods, the injectors `beside` them whose istiod
 * is available (`injectorBeside`), and, with those, the calling ones that
 * reject pods (`injectorRejecting`).
 */
function injectorDown(
  reason: string,
  revision: string | undefined,
  dataplane: string | undefined,
  calling: NamespaceInjector[],
  effect: string,
  beside?: InjectorWebhooks,
  rejecting?: InjectorWebhooks
): MeshState {
  const stopped = [...new Set(calling.flatMap(injector => injector.stoppedIstiods ?? []))].sort();
  const unavailable = unavailableOf(calling);
  const one = calling.length === 1;
  return {
    mode: 'sidecar',
    reason: `${reason}, but ${
      one ? 'a sidecar injector that selects it calls' : 'sidecar injectors that select it call'
    } ${stoppedIstiodsText(stoppedIstiodGroups(stopped, unavailable))}, so ${effect}`,
    revision,
    injectorStopped: stopped,
    ...(unavailable.length > 0 ? { injectorUnavailable: unavailable } : {}),
    injectorEffect: effect,
    injectorStoppedWebhooks: calling.length,
    ...(beside ? { injectorBeside: beside } : {}),
    ...(rejecting ? { injectorRejecting: rejecting } : {}),
    ...(dataplane === 'ambient' ? { ambientIgnored: true } : {}),
  };
}

function ignoresFailure(one: boolean): string {
  return `${
    one ? 'its webhook ignores' : 'their webhooks ignore'
  } the failure (failurePolicy: Ignore)`;
}

/** The istiods of these stopped injectors meant to run with no ready Pod, once each. */
function unavailableOf(injectors: NamespaceInjector[]): UnavailableIstiod[] {
  const all = injectors.flatMap(injector => injector.unavailableIstiods ?? []);
  return all
    .filter((u, i) => all.findIndex(v => v.istiod === u.istiod) === i)
    .sort((a, b) => a.istiod.localeCompare(b.istiod));
}

/**
 * The clause for the Pods stopped injectors reject: the chart's skip Pods
 * labelled `sidecar.istio.io/inject=false`, and others name the Pods by
 * their `objectSelector`. A Pod any of them is called for is rejected.
 */
function rejectedPodsClause(pods: RejectedPods, one: boolean): string {
  if (pods === 'all') return 'new pods are rejected';
  const { optOut, selectors } = pods;
  const listed = selectors.join('; ');
  if (optOut && selectors.length === 0) {
    return `new pods are rejected unless labelled ${SIDECAR_INJECT_ANNOTATION}=false`;
  }
  if (optOut) {
    return `new pods are rejected unless labelled ${SIDECAR_INJECT_ANNOTATION}=false and ${
      selectors.length === 1 ? 'not matching' : 'matching none of'
    } ${listed}`;
  }
  const whose = one ? 'its object selector' : 'their object selectors';
  return selectors.length === 1
    ? `new pods matching ${whose} (${listed}) are rejected`
    : `new pods matching any of ${whose} (${listed}) are rejected`;
}

/**
 * What a restart does to a pod without a sidecar, as a clause, where the
 * injectors' `objectSelector` or a stopped istiod decides it: the
 * webhooks read the pod's own labels, so this can differ from the
 * namespace's verdict. `stopped` are the stopped injectors the outcome
 * comes from, which say how their istiods are down. Undefined when a
 * restart would inject a sidecar.
 */
function restartClause(
  outcome: PodInjection | undefined,
  stopped: NamespaceInjector[]
): string | undefined {
  const istiods = [...new Set(stopped.flatMap(injector => injector.stoppedIstiods ?? []))];
  const how = stoppedHow(istiods, unavailableOf(stopped));
  switch (outcome) {
    case 'rejected':
      return istiods.length === 1
        ? `a restarted pod would be rejected while a sidecar injector's istiod is ${stoppedHowText(
            how
          )}`
        : `a restarted pod would be rejected while the istiods ${
            stopped.length === 1
              ? 'that its rejecting sidecar injector calls'
              : 'that the sidecar injectors rejecting it call'
          } are ${stoppedHowText(how)}`;
    case 'uninjected':
      return `a restarted pod would start without a sidecar: each sidecar injector called for it ignores the failure of ${stoppedIstiodsNoun(
        how,
        istiods.length
      )}`;
    case 'not-called':
      return "a restart would not add a sidecar: no sidecar injector's object selector matches this pod's labels";
    case 'unchecked':
      return "a restart may not add a sidecar, or may be rejected: whether a sidecar injector's istiod is available could not be checked";
    default:
      return undefined;
  }
}

/**
 * The pod opts out of sidecar injection. istiod reads the label when the pod
 * has one, whatever its value, and the annotation only otherwise
 * (injectRequired, pkg/kube/inject/inject.go). From 1.27 it takes exactly
 * `false` as opting out; 1.26 and earlier also took other values, such as `no`
 * or `off`. istiod after 1.32 reads only the label.
 */
export function injectionOptedOut(labels: Labels, annotations: Labels): boolean {
  return injectionValue(labels, annotations) === 'false';
}

function injectionValue(labels: Labels, annotations: Labels): string | undefined {
  const label = labels?.[SIDECAR_INJECT_ANNOTATION];
  return label !== undefined ? label : annotations?.[SIDECAR_INJECT_ANNOTATION];
}

/**
 * A condition for an injection value only istiod 1.26 and earlier read as
 * opting out (any non-empty value but y, yes, true or on); later ones fall back to the
 * default. Which istiod reads it is not known here, so it stays conditional.
 */
export function injectionValueCaveat(labels: Labels, annotations: Labels): string {
  const value = injectionValue(labels, annotations);
  if (!value || value === 'true' || value === 'false') return '';
  if (['y', 'yes', 'true', 'on'].includes(value.toLowerCase())) return '';
  return `istiod is 1.26 or earlier, which reads ${SIDECAR_INJECT_ANNOTATION}=${value} as opting out`;
}

/**
 * A condition for an opt-out read from the annotation alone: istiod after
 * 1.32 reads only the label (injectRequired on istio main), so there it does
 * not opt out.
 */
export function injectionAnnotationCaveat(labels: Labels, annotations: Labels): string {
  return labels?.[SIDECAR_INJECT_ANNOTATION] === undefined &&
    annotations?.[SIDECAR_INJECT_ANNOTATION] === 'false'
    ? 'istiod is newer than 1.32, which reads only the label'
    : '';
}

/**
 * How far istio-cni has captured a pod for ztunnel, from the annotation it
 * sets (pkg/config/constants, cni/pkg/util/podutil.go): `enabled` means
 * captured; `pending` that it redirected the pod but no ztunnel has accepted
 * it, so its connections fail; anything else that it is not captured.
 */
export function ambientCaptureOf(
  pod: KubeObject | undefined | null
): 'enabled' | 'pending' | 'none' {
  const value = annotationsOf(pod)?.[AMBIENT_REDIRECTION];
  return value === 'enabled' || value === 'pending' ? value : 'none';
}

/** The injector state the Pod badge reads, as `useSidecarInjectors` returns it. */
export type InjectorStateLike = InjectorState | null | undefined;

/**
 * The pod's state by istio-cni's mark. `asked` says what asks for ambient, if
 * anything; without a mark the pod is in ambient only once istio-cni reaches
 * it, which it does after the pod's network exists.
 */
function ambientByMark(
  pod: KubeObject,
  asked?: string,
  caveat?: string,
  ztunnel?: ZtunnelPresence
): MeshState {
  const start = asked ? `${asked}; ` : '';
  const tail = caveat ? `; ${caveat}` : '';
  const value = annotationsOf(pod)?.[AMBIENT_REDIRECTION];
  switch (ambientCaptureOf(pod)) {
    case 'enabled':
      // Uninstalling ztunnel leaves a pod's redirection in place (istio.io,
      // ambient Helm install, "Uninstall"): istio-cni only drops its
      // connection to the ztunnel (deleteConn in
      // cni/pkg/nodeagent/ztunnelserver.go), so nothing answers the traffic
      // redirected to it.
      if (ztunnel === 'missing' || ztunnel === 'not-ready') {
        return {
          mode: 'ambient',
          note: 'no-ztunnel',
          reason: `${start}istio-cni redirected this pod to ztunnel (${AMBIENT_REDIRECTION}=enabled), but ${
            ztunnel === 'missing'
              ? 'no ztunnel DaemonSet was found in the cluster'
              : 'the ztunnel DaemonSet reports no ready Pod'
          }, so its connections fail if no ztunnel runs on its node (removing ztunnel leaves the redirection in place)${tail}`,
        };
      }
      // From 1.25 istio-cni writes `enabled` once a ztunnel accepted the pod;
      // before, also when none did (ErrPartialAdd in
      // cni/pkg/nodeagent/server.go at 1.24.0).
      return {
        mode: 'ambient',
        reason: `${start}istio-cni enrolled this pod in ambient (${AMBIENT_REDIRECTION}=enabled) once a ztunnel accepted it, so ztunnel captures it (on Istio 1.24 and earlier, also set when no ztunnel took it)${
          ztunnel === 'unknown'
            ? '; whether a ztunnel still runs could not be checked'
            : ztunnel === 'checking'
            ? '; whether a ztunnel still runs is still being checked'
            : ''
        }${tail}`,
      };
    case 'pending':
      return {
        mode: 'out-of-mesh',
        note: 'ambient-pending',
        reason: `${start}istio-cni redirected this pod to ztunnel, but no ztunnel has accepted it yet (${AMBIENT_REDIRECTION}=pending), so ${
          podNotStarted(pod) ? 'it cannot start' : 'its connections fail'
        } until one does (is ztunnel running on its node?)${tail}`,
      };
    default:
      if (podNotStarted(pod)) {
        return {
          mode: 'unknown',
          note: 'not-started',
          reason: `${start}this pod has not started yet; istio-cni marks it once its network is set up, if istio-cni runs on its node${tail}`,
        };
      }
      return {
        mode: 'out-of-mesh',
        note: 'not-captured',
        reason: `${asked ? `${asked}, but ` : ''}${
          // Istio 1.21 and earlier took this value, set by users, as an opt-out
          // (pkg/config/constants); later istio-cni replaces it on capture.
          value === 'disabled'
            ? `the pod is annotated ${AMBIENT_REDIRECTION}=disabled, so ztunnel does not capture it (an opt-out on Istio 1.21 and earlier; on later ones, is istio-cni running on its node?)`
            : `istio-cni has not marked this pod enrolled in ambient (${AMBIENT_REDIRECTION}), so ztunnel does not capture it (is istio-cni running on its node? is the namespace in istio-cni's excluded namespaces? on Istio 1.22 to 1.24, which do not retry it, did writing the mark fail?)`
        }${tail}`,
      };
  }
}

/**
 * The injected `istio-proxy` container of a pod. Native sidecar mode
 * (ENABLE_NATIVE_SIDECARS) injects it as a restartable init container instead
 * of a regular container.
 */
export function proxyContainer(pod: KubeObject): { name?: string; image?: string } | undefined {
  const spec = (pod.jsonData as any)?.spec ?? {};
  return (
    (spec.containers ?? []).find((c: any) => c.name === PROXY_CONTAINER) ??
    (spec.initContainers ?? []).find(
      (c: any) => c.name === PROXY_CONTAINER && c.restartPolicy === 'Always'
    )
  );
}

/**
 * Mesh state of a pod. The pod's own spec is authoritative: an injected
 * `istio-proxy` container means sidecar regardless of namespace labels.
 */
export function podMeshState(
  pod: KubeObject | undefined | null,
  namespace?: KubeObject | null,
  injectors?: InjectorState | null,
  ztunnel?: ZtunnelPresence
): MeshState {
  const state = podMeshStateOf(pod, namespace, injectors, ztunnel);
  // A pod out of the mesh that has not started is named so, as the Traffic
  // Map does; the reason still says why it stays out.
  return pod && state.mode === 'out-of-mesh' && !state.note && podNotStarted(pod)
    ? { ...state, note: 'not-started' }
    : state;
}

function podMeshStateOf(
  pod: KubeObject | undefined | null,
  namespace?: KubeObject | null,
  injectors?: InjectorState | null,
  ztunnel?: ZtunnelPresence
): MeshState {
  if (!pod) return { mode: 'unknown', reason: 'pod not loaded' };

  const infra = istioInfraRole(pod);
  if (infra) {
    return { mode: 'infra', reason: `${infra}, part of the Istio data plane` };
  }

  // Finished pods no longer run, so no data plane captures them, sidecar or
  // ambient; istio-cni also drops its mark (cni/pkg/nodeagent/informers.go).
  if (podFinished(pod)) {
    return {
      mode: 'out-of-mesh',
      note: 'finished',
      reason: 'this pod has finished and no longer runs',
    };
  }

  const hasProxy = !!proxyContainer(pod);
  const labels = labelsOf(pod) ?? {};
  const annotations = annotationsOf(pod) ?? {};

  if (hasProxy) {
    return { mode: 'sidecar', reason: `pod has an ${PROXY_CONTAINER} container` };
  }

  const podDataplane = labels[DATAPLANE_MODE];
  if (podDataplane === 'none') {
    // istio-cni drops the mark once it removes the pod from ambient
    // (cni/pkg/nodeagent/informers.go); until then the pod is still captured.
    if (ambientCaptureOf(pod) !== 'none') {
      return ambientByMark(
        pod,
        `pod labelled ${DATAPLANE_MODE}=none (opted out), but istio-cni has not removed it from ambient yet`,
        undefined,
        ztunnel
      );
    }
    return { mode: 'out-of-mesh', reason: `pod labelled ${DATAPLANE_MODE}=none (opted out)` };
  }
  // Neither data plane reaches these: istio-cni cannot redirect a network
  // namespace the pod does not own, and the injector skips them too.
  if ((pod.jsonData as any)?.spec?.hostNetwork) {
    return {
      mode: 'out-of-mesh',
      reason: 'host-network pods are never captured by ztunnel, and the injector skips them',
    };
  }
  const podAsked =
    podDataplane === 'ambient' ? `pod labelled ${DATAPLANE_MODE}=ambient` : undefined;

  const nsState = namespaceMeshState(namespace, injectors);
  // istio-cni's mark is set whatever the labels say (its enablement selectors
  // may select the pod), so it decides wherever the pod has not opted out.
  const marked = ambientCaptureOf(pod) !== 'none';
  if (nsState.mode === 'unknown') {
    if (podAsked || marked) return ambientByMark(pod, podAsked, undefined, ztunnel);
    if (podNotStarted(pod)) return { mode: 'unknown', reason: nsState.reason };
    // No sidecar and no mark: neither data plane has it now, whatever the
    // namespace asks; only what a restart would do stays open.
    return {
      mode: 'out-of-mesh',
      reason: `this pod has no sidecar and istio-cni has not marked it enrolled in ambient, so no data plane captures it now (unless, on Istio 1.22 to 1.24, writing the mark failed). What a restart does is unknown: ${nsState.reason}`,
    };
  }
  if (nsState.mode === 'ambient') {
    return ambientByMark(pod, podAsked ?? nsState.reason, undefined, ztunnel);
  }
  // Both labels: istio-cni only leaves out pods that have a sidecar, so one
  // without is eligible for ambient, even though new pods in the namespace get
  // a sidecar. The labels say the same with no ztunnel installed, so the pod
  // counts as ambient only once Istio has marked it enrolled.
  const outcome = podInjection(labelsOf(namespace), labels, namespace?.cluster, injectors);
  // The stopped injectors called for this pod: those that reject it, or
  // all of them when each ignores the failure.
  const called = calledInjectors(labelsOf(namespace), labels, namespace?.cluster, injectors);
  const restartReason = restartClause(
    outcome,
    outcome === 'rejected' ? called.filter(rejectsPods) : called
  );
  // The API server reads only labels; the annotation is read by istiod,
  // which is not reached when its webhook fails.
  const optedOut = injectionOptedOut(labels, annotations);
  // Only istiod reads the value, so this goes only where a restart reaches a
  // running one and would inject, not beside a webhook outcome (restartReason).
  const caveat = injectionValueCaveat(labels, annotations);
  const unless = caveat ? `, unless ${caveat}` : '';
  const annotationOnly = injectionAnnotationCaveat(labels, annotations);
  const optOut = `${SIDECAR_INJECT_ANNOTATION}=false${
    annotationOnly ? `, unless ${annotationOnly}` : ''
  }`;
  // Beside a webhook outcome the API server decides from labels alone, so
  // which istiod reads the annotation does not matter there.
  const optOutLabel = `${SIDECAR_INJECT_ANNOTATION}=false`;
  // A pod captured by ambient in a namespace that asks for a sidecar stays in
  // ambient until a restart gives it one; one meant for ambient but not
  // captured stays out of the mesh.
  if (nsState.ambientIgnored || (nsState.mode === 'sidecar' && (podAsked || marked))) {
    const restart = optedOut
      ? outcome === 'rejected'
        ? `it opts out of injection (${optOutLabel}), but ${restartReason}`
        : `it opts out of injection (${optOut})`
      : nsState.injectorUnverified
      ? `a restart injects a sidecar, which takes precedence, only if a sidecar injector selects the namespace (not verified)${unless}`
      : injectors?.loading
      ? 'whether a restart gives it a sidecar is still being checked'
      : restartReason ?? `a restart would inject a sidecar, which takes precedence${unless}`;
    return ambientByMark(
      pod,
      podAsked ??
        (nsState.ambientIgnored
          ? `namespace labelled ${DATAPLANE_MODE}=ambient and this pod has no sidecar`
          : undefined),
      restart,
      ztunnel
    );
  }
  if (podAsked || marked) return ambientByMark(pod, podAsked, undefined, ztunnel);
  if (nsState.mode === 'sidecar') {
    if (optedOut) {
      return {
        mode: 'out-of-mesh',
        reason:
          outcome === 'rejected'
            ? `injection disabled on the pod (${optOutLabel}), but ${restartReason}`
            : `injection disabled on the pod (${optOut})`,
      };
    }
    // Namespace says inject, but this pod has no proxy -- it predates the
    // label or was never restarted. Worth flagging rather than claiming mesh.
    // Without an injection label, a webhook injects the namespace by default.
    const nsLabels = labelsOf(namespace) ?? {};
    const enables =
      nsLabels[SIDECAR_INJECTION] === undefined && nsLabels[REVISION] === undefined
        ? 'namespace is injected by default'
        : 'namespace enables injection';
    return {
      mode: 'out-of-mesh',
      reason: nsState.injectorUnverified
        ? 'namespace labels ask for injection but this pod has no sidecar (restart required? sidecar injector not verified)'
        : restartReason
        ? `${enables} but this pod has no sidecar, and ${restartReason}`
        : `${enables} but this pod has no sidecar (restart required?${
            caveat ? ` not if ${caveat}` : ''
          })`,
    };
  }
  return { mode: 'out-of-mesh', reason: nsState.reason };
}

/** Each note's label in place of the mode's, and how it colours the badge. */
const NOTE_BADGE: Record<MeshNote, { label?: string; tone: 'warning' | 'plain' }> = {
  'ambient-pending': { label: 'Ambient pending', tone: 'warning' },
  'not-captured': { tone: 'warning' },
  'no-ztunnel': { label: 'Ambient, no ztunnel', tone: 'warning' },
  // Starting or finished is a normal state, not an unknown one.
  'not-started': { label: 'Not started', tone: 'plain' },
  finished: { label: 'Finished', tone: 'plain' },
};

/**
 * What a mesh badge says: its label, from the mode's own one, and its tone:
 * `warning` when new pods are rejected or the note warns, `plain` for a pod
 * starting or finished, else the mode's own colour.
 */
export function meshBadgeText(
  state: MeshState,
  modeLabel: string
): { label: string; tone: 'warning' | 'plain' | 'mode' } {
  const note = state.note ? NOTE_BADGE[state.note] : undefined;
  const label = state.share ? `${modeLabel} ${state.share}` : note?.label ?? modeLabel;
  const tone = state.injectorStopped ? 'warning' : note?.tone ?? 'mode';
  return { label, tone };
}

/**
 * Istio's own components, which are data plane rather than workloads *in* the
 * mesh. ztunnel and waypoint pods both run a container named `istio-proxy`, so
 * container sniffing alone labels them "Sidecar" -- wrong, and it inflates the
 * sidecar count on an ambient cluster.
 *
 * Note this cannot be done by checking `istio.io/dataplane-mode=none` instead:
 * Istio stamps that same label onto genuinely sidecar-injected pods to keep
 * them out of ambient, so that check would flip real sidecars to out-of-mesh.
 */
export function istioInfraRole(pod: KubeObject | undefined | null): string | undefined {
  const labels = labelsOf(pod) ?? {};

  if (labels[GATEWAY_MANAGED]) {
    // istiod marks a waypoint's Pods by its controller, whatever the class is
    // called (fetchWaypointForService, ambient/waypoints.go).
    return labels[GATEWAY_MANAGED] === WAYPOINT_CONTROLLER_LABEL
      ? 'waypoint proxy'
      : 'Istio gateway proxy';
  }
  if (labels[PART_OF] === 'istio') {
    const name = labels[APP_NAME] ?? labels['app'];
    return name ? `Istio ${name}` : 'Istio component';
  }
  return undefined;
}

/**
 * How a pod is in the mesh, in the Traffic Map's panel, from the pod alone: its Istio
 * role first (a waypoint or a gateway runs an `istio-proxy` container too), then a
 * sidecar, then ambient once Istio has enrolled it: `ambient pending` while it
 * waits for a ztunnel, `not started` before it has an IP.
 */
export function podMode(pod: KubeObject): string {
  const infra = istioInfraRole(pod);
  if (infra) return infra;
  if (proxyContainer(pod)) return 'sidecar';
  const capture = ambientCaptureOf(pod);
  if (capture === 'enabled') return 'ambient';
  if (capture === 'pending') return 'ambient pending';
  if (podNotStarted(pod)) return 'not started';
  return 'not in the mesh';
}

export interface WaypointBinding {
  /** Waypoint name, or undefined when the object opts out. */
  name?: string;
  namespace?: string;
  /** Where the binding came from, for display. */
  source: 'object' | 'namespace' | 'none';
  /** True when `istio.io/use-waypoint=none` explicitly disables enrolment. */
  disabled: boolean;
}

/**
 * Resolves which waypoint an object (Service, Pod or Namespace) is enrolled
 * with. Object-level labels win over the namespace default, and the literal
 * value `none` opts out entirely.
 */
export function resolveWaypoint(
  obj: KubeObject | undefined | null,
  namespace: KubeObject | undefined | null
): WaypointBinding {
  const objLabels = labelsOf(obj) ?? {};
  const nsLabels = labelsOf(namespace) ?? {};

  const own = objLabels[USE_WAYPOINT];
  if (own) {
    if (own === 'none') return { source: 'object', disabled: true };
    return {
      name: own,
      namespace: objLabels[USE_WAYPOINT_NAMESPACE] ?? obj?.metadata?.namespace,
      source: 'object',
      disabled: false,
    };
  }

  const inherited = nsLabels[USE_WAYPOINT];
  if (inherited) {
    if (inherited === 'none') return { source: 'namespace', disabled: true };
    return {
      name: inherited,
      namespace: nsLabels[USE_WAYPOINT_NAMESPACE] ?? namespace?.metadata?.name,
      source: 'namespace',
      disabled: false,
    };
  }

  return { source: 'none', disabled: false };
}

/**
 * The Namespace object `obj` lives in. In a multi-cluster view the namespace
 * list holds every selected cluster, so the cluster has to match too.
 */
export function namespaceOf(
  obj: KubeObject,
  namespaces: KubeObject[] | null | undefined
): KubeObject | null {
  return (
    (namespaces ?? []).find(
      n => n.cluster === obj.cluster && n.metadata.name === obj.metadata.namespace
    ) ?? null
  );
}

/**
 * A waypoint's key for {@link waypointCoverage}.
 * `istioctl waypoint apply` names every waypoint `waypoint`, so with several
 * clusters selected `default/waypoint` alone names more than one.
 */
export function waypointKey(cluster: string | undefined, namespace?: string, name?: string) {
  return `${cluster ?? ''}/${namespace ?? ''}/${name ?? ''}`;
}

export interface WaypointCoverage {
  services: Array<{ name: string; namespace: string; source: string }>;
  namespaces: string[];
}

/**
 * What each waypoint covers, by {@link waypointKey}: the namespaces whose label
 * points at it, and the Services that point at it with their own label. A
 * label only names a waypoint in its own cluster.
 */
export function waypointCoverage(
  namespaces: KubeObject[] | null | undefined,
  services: KubeObject[] | null | undefined
): Map<string, WaypointCoverage> {
  const map = new Map<string, WaypointCoverage>();
  const entry = (k: string) => {
    const e = map.get(k) ?? { services: [], namespaces: [] };
    map.set(k, e);
    return e;
  };
  (namespaces ?? []).forEach(ns => {
    const binding = resolveWaypoint(ns, ns);
    if (!binding.name || binding.disabled) return;
    entry(
      waypointKey(ns.cluster, binding.namespace ?? ns.metadata.name, binding.name)
    ).namespaces.push(ns.metadata.name);
  });
  (services ?? []).forEach(svc => {
    // Only a Service's own label counts here, so its namespace is not needed.
    const binding = resolveWaypoint(svc, null);
    if (!binding.name || binding.disabled || binding.source !== 'object') return;
    entry(
      waypointKey(svc.cluster, binding.namespace ?? svc.metadata.namespace, binding.name)
    ).services.push({
      name: svc.metadata.name,
      namespace: svc.metadata.namespace ?? '',
      source: binding.source,
    });
  });
  return map;
}

interface OwnerReference {
  apiVersion?: string;
  kind?: string;
  name?: string;
  uid?: string;
  controller?: boolean;
}

/** The owner that controls `obj`; the API server allows at most one. */
export function controllerOf(obj: KubeObject | null | undefined): OwnerReference | undefined {
  const refs = (obj?.jsonData as any)?.metadata?.ownerReferences;
  return Array.isArray(refs) ? refs.find((ref: OwnerReference) => ref?.controller) : undefined;
}

/** The ReplicaSets a workload's pods may name, and whether the list is whole. */
export interface ReplicaSetsSeen {
  items: KubeObject[] | null | undefined;
  /** The list answered in full for the workload's cluster and namespace. */
  complete: boolean;
}

/**
 * Whether `workload` controls `pod`. A ReplicaSet, StatefulSet, DaemonSet or
 * Job is the pod's own controller. A Deployment controls the ReplicaSet that
 * controls the pod, read from the ReplicaSet list. A ReplicaSet missing from
 * a whole list is gone; missing from a list still loading or refused it is
 * `unsure`. Its name is no proof: a ReplicaSet named after the Deployment
 * can be adopted by another one once orphaned.
 */
export function ownsPod(
  workload: KubeObject,
  pod: KubeObject,
  replicaSets: ReplicaSetsSeen
): 'yes' | 'no' | 'unsure' {
  const uid = workload.metadata.uid;
  if (!uid) return 'yes';
  // A pod with no controller is not run by the workload yet: one its
  // selector matches is adopted (ClaimPods), and counts from then on.
  const ref = controllerOf(pod);
  if (!ref) return 'no';
  if (ref.uid === uid) return 'yes';
  const kind = (workload.jsonData as any)?.kind;
  if (kind !== 'Deployment' || ref.kind !== 'ReplicaSet' || !ref.apiVersion?.startsWith('apps/')) {
    return 'no';
  }
  const listed = (replicaSets.items ?? []).find(
    rs =>
      rs.cluster === workload.cluster &&
      rs.metadata.namespace === workload.metadata.namespace &&
      rs.metadata.uid === ref.uid
  );
  if (listed) return controllerOf(listed)?.uid === uid ? 'yes' : 'no';
  return replicaSets.complete ? 'no' : 'unsure';
}

/**
 * A Deployment row while some matching pods name a ReplicaSet that is not
 * listed: which of them it runs is not known, so neither is its mode.
 */
export function unsureOwnerState(unsure: number, loading: boolean): MeshState {
  const one = unsure === 1;
  return {
    mode: 'unknown',
    reason: `${unsure} matching ${one ? 'pod names a ReplicaSet' : 'pods name ReplicaSets'} not ${
      loading ? 'listed yet' : 'readable here'
    }, so whether this Deployment runs ${one ? 'it' : 'them'} is not known`,
  };
}

/**
 * The live pods a workload runs: same namespace, labels matching
 * `spec.selector`, and controlled by it (Kubernetes does not stop two
 * controllers' selectors overlapping). Evicted and completed pods are left
 * out, they are in no mesh any more and would skew the count. `unsure`
 * counts the matching pods whose controller could not be told.
 */
export function workloadPods(
  workload: KubeObject,
  pods: KubeObject[],
  replicaSets: ReplicaSetsSeen = { items: [], complete: true }
): { pods: KubeObject[]; unsure: number } {
  const selector: LabelSelector | undefined = (workload.jsonData as any)?.spec?.selector;
  // An empty selector would match every pod; a CronJob has none at all.
  if (
    !selector ||
    (Object.keys(selector.matchLabels ?? {}).length === 0 &&
      (selector.matchExpressions ?? []).length === 0)
  ) {
    return { pods: [], unsure: 0 };
  }
  const own: KubeObject[] = [];
  let unsure = 0;
  for (const pod of pods) {
    if (
      // In a multi-cluster view the pod list holds every selected cluster.
      pod.cluster !== workload.cluster ||
      pod.metadata.namespace !== workload.metadata.namespace ||
      podFinished(pod) ||
      !selectorMatches(selector, labelsOf(pod))
    ) {
      continue;
    }
    const owned = ownsPod(workload, pod, replicaSets);
    if (owned === 'yes') own.push(pod);
    else if (owned === 'unsure') unsure++;
  }
  return { pods: own, unsure };
}

// When a workload's pods disagree, name the mesh mode some of them are in.
const MODE_ORDER: MeshMode[] = ['sidecar', 'ambient', 'infra', 'out-of-mesh', 'unknown'];

/** A pod's state without its note, which the workload decides for itself. */
function withoutNote(state: MeshState): MeshState {
  const rest = { ...state };
  delete rest.note;
  return rest;
}

/** Notes of a pod not captured by ztunnel as its labels ask. */
const uncapturedNote = (state: MeshState) =>
  state.note === 'ambient-pending' || state.note === 'not-captured';

/**
 * Mesh state of a workload, read from its pods rather than its pod template:
 * the proxy is injected when a pod is admitted, so a template never has it.
 * Undefined when the workload has no pods.
 */
export function workloadMeshState(
  pods: KubeObject[],
  namespace?: KubeObject | null,
  injectors?: InjectorState | null,
  ztunnel?: ZtunnelPresence
): MeshState | undefined {
  const states = pods.map(pod => podMeshState(pod, namespace, injectors, ztunnel));
  const mode = MODE_ORDER.find(m => states.some(s => s.mode === m));
  if (!mode) return undefined;

  const inMode = states.filter(s => s.mode === mode);
  const others = states.filter(s => s.mode !== mode);
  // Any pod not captured as its labels ask makes the badge a warning, a
  // pending one (its connections fail) before an unmarked one.
  const uncaptured = states.filter(uncapturedNote);
  const capture = uncaptured.find(s => s.note === 'ambient-pending') ?? uncaptured[0];
  const n = states.length;
  const notCaptured = `${uncaptured.length} of ${n} pods ${
    uncaptured.length === 1 ? 'is' : 'are'
  } meant for ambient but not (fully) captured by ztunnel${
    uncaptured.length === 1 ? '' : ', for example'
  }: ${capture?.reason}`;
  // A missing ztunnel turns the badge yellow whichever pod is the example, so
  // the reason says it first.
  const stranded = states.filter(s => s.note === 'no-ztunnel').length;
  const strandedLead = stranded
    ? `${stranded} of ${n} pods ${
        stranded === 1 ? 'is' : 'are'
      } redirected to ztunnel, but no ztunnel DaemonSet was found or it reports no ready Pod, so ${
        stranded === 1 ? 'its' : 'their'
      } connections fail if no ztunnel runs on ${stranded === 1 ? 'its node' : 'their nodes'}; `
    : '';
  if (others.length === 0) {
    if (!capture) {
      if (n === 1) return inMode[0];
      // The pod's own reason speaks of "this pod", and a lifecycle note holds
      // for the workload only when it holds for every pod.
      const same = states.every(s => s.reason === states[0].reason);
      const first = withoutNote(inMode[0]);
      const lifecycle = inMode[0].note;
      const note: MeshNote | undefined = stranded
        ? 'no-ztunnel'
        : (lifecycle === 'not-started' || lifecycle === 'finished') &&
          states.every(s => s.note === lifecycle)
        ? lifecycle
        : undefined;
      return {
        ...first,
        ...(note ? { note } : {}),
        reason: same
          ? `all ${n} pods: ${first.reason}`
          : `${strandedLead}for example: ${first.reason}`,
      };
    }
    if (n === 1) return capture;
    return {
      ...capture,
      // "Ambient pending" only when every pod is pending. A stranded pod is
      // ambient, so it never shares a mode with one not captured.
      note: states.every(s => s.note === 'ambient-pending') ? 'ambient-pending' : 'not-captured',
      reason: notCaptured,
    };
  }
  // The pod that made the badge a warning is the example, or is named first.
  const example = capture && others.includes(capture) ? capture : others[0];
  const lead = capture && capture !== example ? `${notCaptured}; ` : '';
  const first = withoutNote(inMode[0]);
  // With a share the label is the mode's, so the note only colours the badge.
  const note = capture?.note ?? (stranded ? 'no-ztunnel' : undefined);
  return {
    ...first,
    ...(note ? { note } : {}),
    share: `${inMode.length}/${n}`,
    reason: `${strandedLead}${lead}${others.length} of ${n} pods ${
      others.length === 1 ? 'differs' : 'differ, for example'
    }: ${example.reason}`,
  };
}
