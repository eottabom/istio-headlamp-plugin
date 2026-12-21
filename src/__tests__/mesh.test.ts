import { describe, expect, it } from 'vitest';
import { hostMatchesService, parseHost, serviceFqdn } from '../lib/host';
import { InjectorState, namespaceInjectors } from '../lib/injectionParse';
import {
  ambientCaptureOf,
  injectionAnnotationCaveat,
  injectionOptedOut,
  injectionValueCaveat,
  istioInfraRole,
  meshBadgeText,
  MeshNote,
  namespaceMeshState,
  namespaceOf,
  podMeshState,
  podMode,
  proxyContainer,
  resolveWaypoint,
  unsureOwnerState,
  waypointCoverage,
  waypointKey,
  workloadMeshState,
  workloadPods,
} from '../lib/mesh';
import { namespaces, pods, services, waypoints } from './fixtures';
import {
  expr,
  istiodDeployment,
  istiodService,
  istiodSlice,
  namespacesByDefault,
  revisionWebhooks,
  unreadable,
  withBackends,
  withDefaultTag,
  withNamespacesByDefault,
  withoutDefaultTag,
  withStoppedRevision,
} from './injectorFixtures';

const ns = (name: string) => namespaces.find(n => n.metadata.name === name);
const svc = (name: string) => services.find(s => s.metadata.name === name);

/** Fixtures are plain JSON; the mesh helpers only read metadata and jsonData.spec. */
const asObj = (json: any) => ({ metadata: json.metadata, jsonData: json } as any);

describe('namespaceMeshState', () => {
  it('reports ambient for a dataplane-mode=ambient namespace', () => {
    const state = namespaceMeshState(asObj(ns('shop')));
    expect(state.mode).toBe('ambient');
    expect(state.reason).toContain('istio.io/dataplane-mode=ambient');
  });

  it('reports sidecar for an istio-injection=enabled namespace', () => {
    expect(namespaceMeshState(asObj(ns('legacy'))).mode).toBe('sidecar');
  });

  it('reports out-of-mesh for an unlabelled namespace', () => {
    expect(namespaceMeshState(asObj(ns('nomesh'))).mode).toBe('out-of-mesh');
  });

  it('does not treat istio-system itself as enrolled', () => {
    expect(namespaceMeshState(asObj(ns('istio-system'))).mode).toBe('out-of-mesh');
  });

  // The unrevisioned webhook and a `default` revision tag both select
  // istio.io/rev=default, so it is a revision like any other (#30).
  it.each(['default', 'canary', '1-30-1'])('reports sidecar for istio.io/rev=%s', rev => {
    expect(namespaceMeshState(labelled({ 'istio.io/rev': rev }))).toEqual({
      mode: 'sidecar',
      reason: `namespace labelled istio.io/rev=${rev}`,
      revision: rev,
    });
  });

  it('lets istio-injection=disabled win over istio.io/rev', () => {
    const state = namespaceMeshState(
      labelled({ 'istio.io/rev': 'default', 'istio-injection': 'disabled' })
    );
    expect(state.mode).toBe('out-of-mesh');
  });

  it('names istio-injection=enabled as the reason when both labels are set', () => {
    const state = namespaceMeshState(
      labelled({ 'istio.io/rev': 'default', 'istio-injection': 'enabled' })
    );
    expect(state).toMatchObject({ mode: 'sidecar', revision: 'default' });
    expect(state.reason).toBe('namespace labelled istio-injection=enabled');
  });

  // During a canary upgrade, before the label is swapped, the default revision
  // still serves the namespace: the revision webhooks need istio-injection absent.
  it('reads the default revision, not istio.io/rev, while istio-injection=enabled', () => {
    const state = namespaceMeshState(
      labelled({ 'istio.io/rev': 'canary', 'istio-injection': 'enabled' })
    );
    expect(state).toEqual({
      mode: 'sidecar',
      reason:
        'namespace labelled istio-injection=enabled; istio.io/rev=canary is ignored while istio-injection is set',
      revision: 'default',
    });
  });

  // Injection ignores the ambient label and istio-cni leaves pods with a
  // sidecar out of ambient, so new pods get a sidecar (#37).
  it('reads a namespace with both data plane labels as sidecar while injection applies', () => {
    const state = namespaceMeshState(
      labelled({ 'istio.io/rev': 'default', 'istio.io/dataplane-mode': 'ambient' })
    );
    expect(state).toMatchObject({ mode: 'sidecar', revision: 'default' });
    expect(state.reason).toContain('istio.io/dataplane-mode=ambient is ignored');
  });

  it('flags a pod without a proxy in an istio.io/rev=default namespace as needing a restart', () => {
    const plain = asObj({ metadata: { name: 'app', namespace: 'apps' }, spec: { containers: [] } });
    const state = podMeshState(plain, labelled({ 'istio.io/rev': 'default' }));
    expect(state.mode).toBe('out-of-mesh');
    expect(state.reason).toContain('restart required');
  });
});

function labelled(labels: Record<string, string>) {
  return asObj({ metadata: { name: 'apps', labels } });
}

const plainPod = () =>
  asObj({ metadata: { name: 'app', namespace: 'apps' }, spec: { containers: [] } });

// The labels only ask for injection; whether it happens is up to the injector
// webhooks, read here from a kind cluster with and without the default tag.
describe('namespaceMeshState with the injector webhooks', () => {
  const revDefault = labelled({ 'istio.io/rev': 'default' });

  it('reports sidecar when an injector selects the namespace', () => {
    expect(namespaceMeshState(revDefault, withDefaultTag)).toEqual({
      mode: 'sidecar',
      reason: 'namespace labelled istio.io/rev=default',
      revision: 'default',
    });
    expect(
      namespaceMeshState(labelled({ 'istio-injection': 'enabled' }), withDefaultTag).mode
    ).toBe('sidecar');
  });

  // The injector of a revision scaled to zero has nothing behind it (#64).
  it('reports a namespace whose injector istiod is scaled to zero', () => {
    expect(namespaceMeshState(labelled({ 'istio.io/rev': '1-29' }), withStoppedRevision)).toEqual({
      mode: 'sidecar',
      reason:
        'namespace labelled istio.io/rev=1-29, but a sidecar injector that selects it calls istio-system/istiod-1-29, which is scaled to zero, so new pods are rejected unless labelled sidecar.istio.io/inject=false',
      revision: '1-29',
      injectorStopped: ['istio-system/istiod-1-29'],
      injectorEffect: 'new pods are rejected unless labelled sidecar.istio.io/inject=false',
      injectorStoppedWebhooks: 1,
    });
    expect(
      namespaceMeshState(labelled({ 'istio.io/rev': '1-30' }), withStoppedRevision).injectorStopped
    ).toBeUndefined();
  });

  it('names every stopped istiod behind the injector', () => {
    const second = {
      ...istiodDeployment('1-29', 0),
      metadata: { name: 'istiod-1-29-b', namespace: 'istio-system' },
    };
    const state = namespaceMeshState(labelled({ 'istio.io/rev': '1-29' }), {
      loading: false,
      injectors: withBackends(
        namespaceInjectors([{ jsonData: revisionWebhooks('1-29') }]),
        [istiodService('1-29')],
        [istiodDeployment('1-29', 0), second]
      ),
    });
    expect(state.injectorStopped).toEqual([
      'istio-system/istiod-1-29',
      'istio-system/istiod-1-29-b',
    ]);
    expect(state.reason).toContain(
      'a sidecar injector that selects it calls istio-system/istiod-1-29, istio-system/istiod-1-29-b, which are scaled to zero'
    );
  });

  // An istiod that runs but keeps crashing answers no call either.
  describe('an injector whose istiod reports Available=False', () => {
    const crashing = (options: Parameters<typeof revisionWebhooks>[1] = {}): InjectorState => ({
      loading: false,
      injectors: withBackends(
        namespaceInjectors([{ jsonData: revisionWebhooks('1-29', options) }]),
        [istiodService('1-29')],
        [istiodDeployment('1-29', 1, { available: false })],
        [istiodSlice('1-29', [false])]
      ),
    });
    const ns = labelled({ 'istio.io/rev': '1-29' });

    it('warns as for a stopped one, with the condition’s reason', () => {
      expect(namespaceMeshState(ns, crashing())).toEqual({
        mode: 'sidecar',
        reason:
          'namespace labelled istio.io/rev=1-29, but a sidecar injector that selects it calls istio-system/istiod-1-29, which is not available (MinimumReplicasUnavailable), so new pods are rejected unless labelled sidecar.istio.io/inject=false',
        revision: '1-29',
        injectorStopped: ['istio-system/istiod-1-29'],
        injectorUnavailable: [
          { istiod: 'istio-system/istiod-1-29', reason: 'MinimumReplicasUnavailable' },
        ],
        injectorEffect: 'new pods are rejected unless labelled sidecar.istio.io/inject=false',
        injectorStoppedWebhooks: 1,
      });
    });

    it('says a restarted pod is rejected while it is not available', () => {
      expect(podMeshState(plainPod(), ns, crashing()).reason).toContain(
        "a restarted pod would be rejected while a sidecar injector's istiod is not available"
      );
    });

    it('says a restarted pod starts without a sidecar when its webhook fails open', () => {
      expect(podMeshState(plainPod(), ns, crashing({ failurePolicy: 'Ignore' })).reason).toContain(
        'each sidecar injector called for it ignores the failure of an istiod that is not available'
      );
    });

    // Two injectors calling the same istiod name it once.
    it('names an istiod two injectors call once', () => {
      const state: InjectorState = {
        loading: false,
        injectors: withBackends(
          namespaceInjectors([
            { jsonData: revisionWebhooks('1-29') },
            { jsonData: revisionWebhooks('1-29', { name: 'istio-sidecar-injector-1-29-copy' }) },
          ]),
          [istiodService('1-29')],
          [istiodDeployment('1-29', 1, { available: false })],
          [istiodSlice('1-29')]
        ),
      };
      expect(namespaceMeshState(ns, state)).toMatchObject({
        injectorStopped: ['istio-system/istiod-1-29'],
        injectorUnavailable: [
          { istiod: 'istio-system/istiod-1-29', reason: 'MinimumReplicasUnavailable' },
        ],
        injectorStoppedWebhooks: 2,
      });
      expect(podMeshState(plainPod(), ns, state).reason).toContain(
        "a restarted pod would be rejected while a sidecar injector's istiod is not available"
      );
    });

    it('names one scaled to zero and one not available apart', () => {
      const scaled = {
        ...istiodDeployment('1-29', 0),
        metadata: { name: 'istiod-1-29-b', namespace: 'istio-system' },
      };
      const state = namespaceMeshState(ns, {
        loading: false,
        injectors: withBackends(
          namespaceInjectors([{ jsonData: revisionWebhooks('1-29') }]),
          [istiodService('1-29')],
          [istiodDeployment('1-29', 1, { available: false }), scaled],
          [istiodSlice('1-29')]
        ),
      });
      expect(state.reason).toContain(
        'calls istio-system/istiod-1-29-b, which is scaled to zero, and istio-system/istiod-1-29, which is not available (MinimumReplicasUnavailable), so'
      );
      expect(
        podMeshState(plainPod(), ns, {
          loading: false,
          injectors: withBackends(
            namespaceInjectors([{ jsonData: revisionWebhooks('1-29') }]),
            [istiodService('1-29')],
            [istiodDeployment('1-29', 1, { available: false }), scaled],
            [istiodSlice('1-29')]
          ),
        }).reason
      ).toContain(
        'a restarted pod would be rejected while the istiods that its rejecting sidecar injector calls are scaled to zero or not available'
      );
    });
  });

  // The restart reason names only the istiods of the injectors that decide
  // it: those that reject the pod, among those its labels match.
  it('names the istiods of the injectors that decide the restart', () => {
    const ns = labelled({ 'istio.io/rev': '1-29' });
    const injector = (
      webhook: string,
      failurePolicy: string,
      istiod: string,
      unavailable: boolean,
      objectSelector?: { matchLabels: Record<string, string> }
    ) => ({
      configuration: 'istio-sidecar-injector-1-29',
      webhook,
      namespaceSelector: { matchLabels: { 'istio.io/rev': '1-29' } },
      objectSelector,
      service: { namespace: 'istio-system', name: 'istiod-1-29', port: 443 },
      failurePolicy,
      serving: 'stopped' as const,
      stoppedIstiods: [istiod],
      ...(unavailable ? { unavailableIstiods: [{ istiod }] } : {}),
    });
    const reason = (injectors: ReturnType<typeof injector>[]) =>
      podMeshState(plainPod(), ns, { loading: false, injectors }).reason;
    // An Ignore injector does not reject the pod.
    expect(
      reason([
        injector('rev.namespace.sidecar-injector.istio.io', 'Fail', 'istio-system/a', false),
        injector('namespace.sidecar-injector.istio.io', 'Ignore', 'istio-system/b', true),
      ])
    ).toContain(
      "a restarted pod would be rejected while a sidecar injector's istiod is scaled to zero"
    );
    // One whose object selector does not match the pod is not called for it.
    expect(
      reason([
        injector('rev.namespace.sidecar-injector.istio.io', 'Fail', 'istio-system/a', true),
        injector('namespace.sidecar-injector.istio.io', 'Fail', 'istio-system/b', false, {
          matchLabels: { app: 'other' },
        }),
      ])
    ).toContain(
      "a restarted pod would be rejected while a sidecar injector's istiod is not available"
    );
  });

  it('tells a pod without a sidecar that a restart would be rejected', () => {
    const state = podMeshState(
      plainPod(),
      labelled({ 'istio.io/rev': '1-29' }),
      withStoppedRevision
    );
    expect(state.mode).toBe('out-of-mesh');
    expect(state.reason).toContain('a restarted pod would be rejected');
    expect(state.reason).not.toContain('restart required');
  });

  /** `1-29` scaled to zero with no endpoint left, its webhook built with `options`. */
  const stoppedWith = (options: Parameters<typeof revisionWebhooks>[1]): InjectorState => ({
    loading: false,
    injectors: withBackends(
      namespaceInjectors([{ jsonData: revisionWebhooks('1-29', options) }]),
      [istiodService('1-29')],
      [istiodDeployment('1-29', 0)],
      [istiodSlice('1-29')]
    ),
  });
  const payments = stoppedWith({ objectSelector: { matchLabels: { team: 'payments' } } });
  const failsOpen = stoppedWith({ failurePolicy: 'Ignore' });

  // The webhook is called only for Pods its objectSelector matches.
  it('names the Pods a custom objectSelector sends to the stopped webhook', () => {
    const state = namespaceMeshState(labelled({ 'istio.io/rev': '1-29' }), payments);
    expect(state.injectorEffect).toBe(
      'new pods matching its object selector (team=payments) are rejected'
    );
    expect(state.reason).toContain('so new pods matching its object selector (team=payments)');
  });

  it('judges a pod’s restart by the stopped webhook’s objectSelector', () => {
    const ns = labelled({ 'istio.io/rev': '1-29' });
    const web = podMeshState(plainPod(), ns, payments);
    expect(web.reason).toBe(
      "namespace enables injection but this pod has no sidecar, and a restart would not add a sidecar: no sidecar injector's object selector matches this pod's labels"
    );
    const pay = asObj({
      metadata: { name: 'pay', namespace: 'apps', labels: { team: 'payments' } },
      spec: { containers: [] },
    });
    expect(podMeshState(pay, ns, payments).reason).toContain('a restarted pod would be rejected');
  });

  // The webhook is not called for it, so a restart leaves it in ambient.
  it('does not promise a sidecar to a pod no webhook is called for in a dual-labelled namespace', () => {
    const ns = labelled({ 'istio.io/rev': '1-29', 'istio.io/dataplane-mode': 'ambient' });
    const state = podMeshState(plainPod(), ns, payments);
    expect(state.reason).toContain(
      "a restart would not add a sidecar: no sidecar injector's object selector matches this pod's labels"
    );
    expect(state.reason).not.toContain('would inject a sidecar');
  });

  // A Pod any rejecting webhook is called for is rejected.
  it('names every Pod the stopped webhooks reject, the chart’s and a custom selector', () => {
    const both: InjectorState = {
      loading: false,
      injectors: withBackends(
        namespaceInjectors([
          { jsonData: revisionWebhooks('1-29') },
          {
            jsonData: revisionWebhooks('1-29', {
              name: 'payments-injector',
              objectSelector: { matchLabels: { team: 'payments' } },
            }),
          },
        ]),
        [istiodService('1-29')],
        [istiodDeployment('1-29', 0)]
      ),
    };
    expect(namespaceMeshState(labelled({ 'istio.io/rev': '1-29' }), both).injectorEffect).toBe(
      'new pods are rejected unless labelled sidecar.istio.io/inject=false and not matching team=payments'
    );
    const two: InjectorState = {
      loading: false,
      injectors: withBackends(
        namespaceInjectors([
          {
            jsonData: revisionWebhooks('1-29', {
              objectSelector: { matchLabels: { team: 'payments' } },
            }),
          },
          {
            jsonData: revisionWebhooks('1-29', {
              name: 'web-injector',
              objectSelector: { matchLabels: { team: 'web' } },
            }),
          },
        ]),
        [istiodService('1-29')],
        [istiodDeployment('1-29', 0)]
      ),
    };
    expect(namespaceMeshState(labelled({ 'istio.io/rev': '1-29' }), two)).toMatchObject({
      injectorEffect:
        'new pods matching any of their object selectors (team=payments; team=web) are rejected',
      injectorStoppedWebhooks: 2,
    });
    expect(namespaceMeshState(labelled({ 'istio.io/rev': '1-29' }), two).reason).toContain(
      'but sidecar injectors that select it call istio-system/istiod-1-29, which is scaled to zero'
    );
    const exists = stoppedWith({ objectSelector: { matchExpressions: [expr('all', 'Exists')] } });
    expect(namespaceMeshState(labelled({ 'istio.io/rev': '1-29' }), exists).injectorEffect).toBe(
      'new pods matching its object selector (all) are rejected'
    );
  });

  // The API server reads only labels; istiod, which reads the annotation, is down.
  it('tells a pod that opts out by annotation only that a restart is still rejected', () => {
    const annotated = asObj({
      metadata: {
        name: 'app',
        namespace: 'apps',
        annotations: { 'sidecar.istio.io/inject': 'false' },
      },
      spec: { containers: [] },
    });
    const ns = labelled({ 'istio.io/rev': '1-29' });
    expect(podMeshState(annotated, ns, withStoppedRevision).reason).toBe(
      // Beside a webhook outcome only labels count, so no istiod condition.
      "injection disabled on the pod (sidecar.istio.io/inject=false), but a restarted pod would be rejected while a sidecar injector's istiod is scaled to zero"
    );
    const labelledOut = asObj({
      metadata: { name: 'app', namespace: 'apps', labels: { 'sidecar.istio.io/inject': 'false' } },
      spec: { containers: [] },
    });
    expect(podMeshState(labelledOut, ns, withStoppedRevision).reason).toBe(
      'injection disabled on the pod (sidecar.istio.io/inject=false)'
    );
    const dual = labelled({ 'istio.io/rev': '1-29', 'istio.io/dataplane-mode': 'ambient' });
    expect(podMeshState(annotated, dual, withStoppedRevision).reason).toContain(
      'it opts out of injection (sidecar.istio.io/inject=false), but a restarted pod would be rejected'
    );
  });

  // failurePolicy: Ignore admits the Pod, and nothing injects it.
  it('says new pods start without a sidecar when the stopped webhook fails open', () => {
    const state = namespaceMeshState(labelled({ 'istio.io/rev': '1-29' }), failsOpen);
    expect(state).toMatchObject({
      mode: 'sidecar',
      injectorStopped: ['istio-system/istiod-1-29'],
      injectorEffect:
        'new pods start without a sidecar, as its webhook ignores the failure (failurePolicy: Ignore)',
    });
    expect(podMeshState(plainPod(), labelled({ 'istio.io/rev': '1-29' }), failsOpen).reason).toBe(
      'namespace enables injection but this pod has no sidecar, and a restarted pod would start without a sidecar: each sidecar injector called for it ignores the failure of an istiod scaled to zero'
    );
  });

  // Another revision injects the namespace too, but its objectSelector
  // may not pick every pod the stopped one is called for.
  it('warns of a stopped injector that fails open while another injects other pods', () => {
    const alongside = (objectSelector?: any): InjectorState => ({
      loading: false,
      injectors: withBackends(
        namespaceInjectors([
          {
            jsonData: revisionWebhooks('1-29', {
              failurePolicy: 'Ignore',
              objectSelector: { matchLabels: { team: 'payments' } },
            }),
          },
          { jsonData: revisionWebhooks('1-30', { selects: '1-29', objectSelector }) },
        ]),
        [istiodService('1-29'), istiodService('1-30')],
        [istiodDeployment('1-29', 0), istiodDeployment('1-30', 1)],
        [istiodSlice('1-29')]
      ),
    });
    const ns = labelled({ 'istio.io/rev': '1-29' });
    expect(namespaceMeshState(ns, alongside({ matchLabels: { team: 'web' } }))).toMatchObject({
      mode: 'sidecar',
      injectorStopped: ['istio-system/istiod-1-29'],
      injectorEffect:
        'new pods its objectSelector picks (team=payments) and no other sidecar injector is called for, if any, start without a sidecar, as its webhook ignores the failure (failurePolicy: Ignore)',
      injectorStoppedWebhooks: 1,
      // The remedy widens the working one's objectSelector instead of relabelling.
      injectorBeside: { configurations: ['istio-sidecar-injector-1-30'], webhooks: 1 },
    });
    // The chart's selector, or the same one, stands in for it.
    for (const objectSelector of [undefined, { matchLabels: { team: 'payments' } }]) {
      expect(namespaceMeshState(ns, alongside(objectSelector)).injectorStopped).toBeUndefined();
    }
    // One that could not be read may reject pods instead, which is said first.
    const web = alongside({ matchLabels: { team: 'web' } });
    const unread: InjectorState = {
      ...web,
      injectors: [web.injectors[0], { ...web.injectors[1], serving: 'unreadable' }],
    };
    expect(namespaceMeshState(ns, unread)).toMatchObject({ injectorUnchecked: true });
    expect(namespaceMeshState(ns, unread).injectorStopped).toBeUndefined();
    // Only an injector known to work is named: one with no istiod to check
    // (a URL webhook) may be down as well, and alone it leaves the relabel.
    const urlWebhook = {
      ...web.injectors[1],
      configuration: 'remote-injector',
      service: undefined,
      serving: 'unknown' as const,
    };
    expect(
      namespaceMeshState(ns, { ...web, injectors: [...web.injectors, urlWebhook] }).injectorBeside
    ).toEqual({ configurations: ['istio-sidecar-injector-1-30'], webhooks: 1 });
    const onlyUnknown = namespaceMeshState(ns, {
      ...web,
      injectors: [web.injectors[0], urlWebhook],
    });
    expect(onlyUnknown.injectorStopped).toEqual(['istio-system/istiod-1-29']);
    expect(onlyUnknown.injectorBeside).toBeUndefined();
    // One that fails closed rejects its pods whatever the other is called
    // for, so once the other is widened its webhook has to go.
    const closed: InjectorState = {
      ...web,
      injectors: [{ ...web.injectors[0], failurePolicy: 'Fail' }, web.injectors[1]],
    };
    expect(namespaceMeshState(ns, closed)).toMatchObject({
      injectorStopped: ['istio-system/istiod-1-29'],
      injectorEffect: 'new pods matching its object selector (team=payments) are rejected',
      injectorBeside: { configurations: ['istio-sidecar-injector-1-30'], webhooks: 1 },
      injectorRejecting: { configurations: [web.injectors[0].configuration], webhooks: 1 },
    });
    // Alone, it leaves the relabel.
    const closedAlone = namespaceMeshState(ns, { ...closed, injectors: [closed.injectors[0]] });
    expect(closedAlone.injectorStopped).toEqual(['istio-system/istiod-1-29']);
    expect(closedAlone.injectorBeside).toBeUndefined();
    expect(closedAlone.injectorRejecting).toBeUndefined();
  });

  it('does not promise a sidecar on restart in a dual-labelled namespace that fails open', () => {
    const ns = labelled({ 'istio.io/rev': '1-29', 'istio.io/dataplane-mode': 'ambient' });
    const state = podMeshState(plainPod(), ns, failsOpen);
    expect(state.reason).toContain(
      'a restarted pod would start without a sidecar: each sidecar injector called for it ignores the failure of an istiod scaled to zero'
    );
    expect(state.reason).not.toContain('would inject a sidecar');
  });

  it('says when whether the injector’s istiod is available could not be checked', () => {
    const refused: InjectorState = {
      loading: false,
      injectors: withBackends(
        namespaceInjectors([{ jsonData: revisionWebhooks('1-29') }]),
        null,
        null
      ).map(injector => ({ ...injector, serving: 'unreadable' as const })),
    };
    expect(namespaceMeshState(labelled({ 'istio.io/rev': '1-29' }), refused)).toEqual({
      mode: 'sidecar',
      reason:
        "namespace labelled istio.io/rev=1-29 (whether a sidecar injector's istiod is available could not be checked)",
      revision: '1-29',
      injectorUnchecked: true,
    });
    expect(podMeshState(plainPod(), labelled({ 'istio.io/rev': '1-29' }), refused).reason).toBe(
      "namespace enables injection but this pod has no sidecar, and a restart may not add a sidecar, or may be rejected: whether a sidecar injector's istiod is available could not be checked"
    );
    // One that fails open next to a running one cannot change what pods get.
    const running = withBackends(
      namespaceInjectors([{ jsonData: revisionWebhooks('1-30', { selects: '1-29' }) }]),
      [istiodService('1-30')],
      [istiodDeployment('1-30', 1)]
    );
    const refusedOpen = namespaceInjectors([
      { jsonData: revisionWebhooks('1-29', { failurePolicy: 'Ignore' }) },
    ]).map(injector => ({ ...injector, serving: 'unreadable' as const }));
    expect(
      namespaceMeshState(labelled({ 'istio.io/rev': '1-29' }), {
        loading: false,
        injectors: [...refusedOpen, ...running],
      })
    ).toEqual({
      mode: 'sidecar',
      reason: 'namespace labelled istio.io/rev=1-29',
      revision: '1-29',
    });
    // Still loading says nothing yet.
    const pending: InjectorState = {
      loading: false,
      injectors: withBackends(
        namespaceInjectors([{ jsonData: revisionWebhooks('1-29') }]),
        null,
        null
      ),
    };
    expect(namespaceMeshState(labelled({ 'istio.io/rev': '1-29' }), pending).reason).toBe(
      'namespace labelled istio.io/rev=1-29'
    );
  });

  it('reports out of mesh when no injector selects istio.io/rev=default', () => {
    const state = namespaceMeshState(revDefault, withoutDefaultTag);
    expect(state).toMatchObject({
      mode: 'out-of-mesh',
      revision: 'default',
      injectorMissing: true,
    });
    expect(state.reason).toBe(
      'namespace labelled istio.io/rev=default, but no sidecar injector webhook selects this namespace'
    );
  });

  it('reports the default revision for both injection labels, whether or not an injector selects it', () => {
    const canary = labelled({ 'istio.io/rev': 'canary', 'istio-injection': 'enabled' });
    expect(namespaceMeshState(canary, withDefaultTag)).toMatchObject({
      mode: 'sidecar',
      revision: 'default',
    });
    expect(namespaceMeshState(canary, withoutDefaultTag)).toMatchObject({
      mode: 'out-of-mesh',
      revision: 'default',
      injectorMissing: true,
    });
  });

  // The Namespace page uses the flag to say "install the revision" rather than
  // "add a label"; a namespace with no labels at all must not get it.
  it('flags only a labelled namespace that no injector selects', () => {
    expect(namespaceMeshState(labelled({}), withoutDefaultTag).injectorMissing).toBeUndefined();
    expect(namespaceMeshState(revDefault, withDefaultTag).injectorMissing).toBeUndefined();
    expect(namespaceMeshState(revDefault, unreadable).injectorMissing).toBeUndefined();
    expect(
      namespaceMeshState(
        labelled({ 'istio.io/rev': 'default', 'istio-injection': 'disabled' }),
        withoutDefaultTag
      ).injectorMissing
    ).toBeUndefined();
  });

  // The webhook list answered but holds no Istio injector, for example after
  // the last control plane was removed: nothing will inject.
  it('reports out of mesh when the webhooks were read and none is Istio’s', () => {
    const state = namespaceMeshState(revDefault, { loading: false, injectors: [] });
    expect(state).toMatchObject({ mode: 'out-of-mesh', injectorMissing: true });
  });

  it('reports out of mesh for a revision with no webhook', () => {
    expect(namespaceMeshState(labelled({ 'istio.io/rev': 'canary' }), withDefaultTag).mode).toBe(
      'out-of-mesh'
    );
  });

  it('keeps sidecar but says so when the injectors could not be read', () => {
    expect(namespaceMeshState(revDefault, unreadable)).toEqual({
      mode: 'sidecar',
      reason: 'namespace labelled istio.io/rev=default (sidecar injector not verified)',
      revision: 'default',
      injectorUnverified: true,
    });
  });

  // A present istio-injection label, even an empty one, keeps the revision
  // webhooks from selecting the namespace; the labels alone say as much.
  it.each([undefined, withDefaultTag])(
    'explains why istio-injection="" stops istio.io/rev=default (injectors: %#)',
    injectors => {
      const state = namespaceMeshState(
        labelled({ 'istio.io/rev': 'default', 'istio-injection': '' }),
        injectors
      );
      expect(state).toEqual({
        mode: 'out-of-mesh',
        reason:
          'namespace labelled istio-injection="", which keeps istio.io/rev=default from selecting a revision',
      });
    }
  );

  it('names istio-injection=disabled as the reason on its own', () => {
    expect(namespaceMeshState(labelled({ 'istio-injection': 'disabled' }))).toEqual({
      mode: 'out-of-mesh',
      reason: 'namespace labelled istio-injection=disabled',
    });
  });

  it('gives no restart hint when no injector would add the sidecar', () => {
    const state = podMeshState(plainPod(), revDefault, withoutDefaultTag);
    expect(state.mode).toBe('out-of-mesh');
    expect(state.reason).not.toContain('restart');
    expect(state.reason).toContain('no sidecar injector webhook selects');
  });

  it('keeps the restart hint, marked unverified, when the injectors are unreadable', () => {
    const state = podMeshState(plainPod(), revDefault, unreadable);
    expect(state.mode).toBe('out-of-mesh');
    expect(state.reason).toContain('restart required?');
    expect(state.reason).toContain('sidecar injector not verified');
  });

  describe('with both data plane labels', () => {
    const both = (extra: Record<string, string>) =>
      labelled({ 'istio.io/dataplane-mode': 'ambient', ...extra });

    it.each([
      ['istio-injection=enabled', { 'istio-injection': 'enabled' }],
      ['istio.io/rev=default', { 'istio.io/rev': 'default' }],
    ])('is sidecar when an injector selects %s', (_label, extra) => {
      const state = namespaceMeshState(both(extra), withDefaultTag);
      expect(state.mode).toBe('sidecar');
      expect(state.reason).toContain('ambient is ignored while sidecar injection applies');
    });

    // Nothing will inject, so ztunnel takes the pods as labelled.
    it('is ambient when no injector selects the namespace', () => {
      expect(namespaceMeshState(both({ 'istio.io/rev': 'default' }), withoutDefaultTag)).toEqual({
        mode: 'ambient',
        reason: 'namespace labelled istio.io/dataplane-mode=ambient',
        revision: 'default',
      });
    });

    it('is sidecar, marked unverified, when the injectors cannot be read', () => {
      expect(namespaceMeshState(both({ 'istio-injection': 'enabled' }), unreadable)).toMatchObject({
        mode: 'sidecar',
        injectorUnverified: true,
      });
    });

    it('is ambient when injection is switched off', () => {
      expect(namespaceMeshState(both({ 'istio-injection': 'disabled' })).mode).toBe('ambient');
    });

    // Istio marks the pods it enrolled; the labels alone say the same with no
    // ztunnel installed.
    const enrolled = (annotations: Record<string, string> = {}) =>
      asObj({
        metadata: {
          name: 'app',
          namespace: 'apps',
          annotations: { 'ambient.istio.io/redirection': 'enabled', ...annotations },
        },
        spec: { containers: [] },
      });

    it('does not claim ambient for a pod Istio has not enrolled', () => {
      const state = podMeshState(
        plainPod(),
        both({ 'istio-injection': 'enabled' }),
        withDefaultTag
      );
      expect(state.mode).toBe('out-of-mesh');
      expect(state.reason).toContain('has not marked this pod enrolled in ambient');
      expect(state.reason).not.toContain('so ztunnel captures it');
    });

    // istio-cni only leaves out pods that have a sidecar.
    it('keeps a pod without a sidecar in ambient once enrolled', () => {
      const state = podMeshState(
        enrolled(),
        both({ 'istio-injection': 'enabled' }),
        withDefaultTag
      );
      expect(state.mode).toBe('ambient');
      expect(state.reason).toContain('a restart would inject a sidecar');
    });

    // With the webhooks unread, the default tag may be gone: a restart then
    // leaves the pod in ambient, so the hint cannot be a promise.
    it('keeps the restart hint conditional when the injectors are unreadable', () => {
      const state = podMeshState(enrolled(), both({ 'istio.io/rev': 'default' }), unreadable);
      expect(state.mode).toBe('ambient');
      expect(state.reason).not.toContain('a restart would inject');
      expect(state.reason).toContain('only if a sidecar injector selects the namespace');
    });

    // Measured on kind: an opted-out pod is in ambient, and a restart changes nothing.
    it('does not promise a sidecar on restart to a pod that opts out', () => {
      const pod = enrolled({ 'sidecar.istio.io/inject': 'false' });
      const state = podMeshState(pod, both({ 'istio-injection': 'enabled' }), withDefaultTag);
      expect(state.mode).toBe('ambient');
      expect(state.reason).toContain('opts out of injection');
      expect(state.reason).not.toContain('restart');
    });

    it('reads a pod with a sidecar as sidecar', () => {
      const pod = asObj({
        metadata: { name: 'app', namespace: 'apps' },
        spec: { containers: [{ name: 'istio-proxy' }] },
      });
      expect(podMeshState(pod, both({ 'istio-injection': 'enabled' })).mode).toBe('sidecar');
    });
  });

  // Measured on kind: dataplane-mode=none keeps pods out of ambient, but the
  // injector does not look at it, so new pods still get a sidecar.
  describe('with dataplane-mode=none and an injection label', () => {
    const noneInj = labelled({
      'istio.io/dataplane-mode': 'none',
      'istio-injection': 'enabled',
    });

    it('is sidecar while an injector selects the namespace', () => {
      const state = namespaceMeshState(noneInj, withDefaultTag);
      expect(state.mode).toBe('sidecar');
      expect(state.reason).toContain('dataplane-mode=none only keeps pods out of ambient');
    });

    it('is out of mesh when nothing would inject', () => {
      expect(namespaceMeshState(noneInj, withoutDefaultTag)).toEqual({
        mode: 'out-of-mesh',
        reason: 'namespace labelled istio.io/dataplane-mode=none',
      });
    });

    it('asks for a restart of a pod that predates the label', () => {
      const state = podMeshState(plainPod(), noneInj, withDefaultTag);
      expect(state.mode).toBe('out-of-mesh');
      expect(state.reason).toContain('restart required');
    });
  });

  it('keeps dataplane-mode=none on its own out of the mesh', () => {
    expect(namespaceMeshState(labelled({ 'istio.io/dataplane-mode': 'none' }))).toEqual({
      mode: 'out-of-mesh',
      reason: 'namespace labelled istio.io/dataplane-mode=none',
    });
  });

  describe('pod-level cases around the namespace labels', () => {
    const appPod = (labels: Record<string, string>, annotations: Record<string, string> = {}) =>
      asObj({
        metadata: { name: 'app', namespace: 'apps', labels, annotations },
        spec: { containers: [] },
      });
    const enrolled = { 'ambient.istio.io/redirection': 'enabled' };
    const pending = { 'ambient.istio.io/redirection': 'pending' };

    // ztunnel captures only what istio-cni marked; a label alone captures nothing.
    it('takes a pod’s own ambient label as ambient once istio-cni captured it', () => {
      const asked = { 'istio.io/dataplane-mode': 'ambient' };
      expect(podMeshState(appPod(asked, enrolled), labelled({})).mode).toBe('ambient');
      expect(podMeshState(appPod(asked), labelled({}))).toMatchObject({
        mode: 'out-of-mesh',
        note: 'not-captured',
      });
    });

    it('does not call a pod ambient from its namespace label alone', () => {
      const ambientNs = labelled({ 'istio.io/dataplane-mode': 'ambient' });
      expect(podMeshState(appPod({}, enrolled), ambientNs)).toMatchObject({ mode: 'ambient' });
      const state = podMeshState(appPod({}), ambientNs);
      expect(state).toMatchObject({ mode: 'out-of-mesh', note: 'not-captured' });
      expect(state.reason).toBe(
        "namespace labelled istio.io/dataplane-mode=ambient, but istio-cni has not marked this pod enrolled in ambient (ambient.istio.io/redirection), so ztunnel does not capture it (is istio-cni running on its node? is the namespace in istio-cni's excluded namespaces? on Istio 1.22 to 1.24, which do not retry it, did writing the mark fail?)"
      );
    });

    // Partly captured: no ztunnel accepted it, so its traffic is held.
    it('says a pod pending a ztunnel cannot connect', () => {
      const state = podMeshState(
        appPod({}, pending),
        labelled({ 'istio.io/dataplane-mode': 'ambient' })
      );
      expect(state).toMatchObject({ mode: 'out-of-mesh', note: 'ambient-pending' });
      expect(state.reason).toContain('so its connections fail until one does');
    });

    // istio-cni marks pods whatever the labels say (its enablement selectors
    // may pick them), so the mark decides wherever it is present.
    it('takes istio-cni’s mark whatever the namespace labels say', () => {
      expect(podMeshState(appPod({}, enrolled), null).mode).toBe('ambient');
      expect(podMeshState(appPod({}, pending), null)).toMatchObject({
        mode: 'out-of-mesh',
        note: 'ambient-pending',
      });
      // No sidecar and no mark: out of the mesh now, whatever the namespace.
      expect(podMeshState(appPod({}), null)).toMatchObject({ mode: 'out-of-mesh' });
      expect(podMeshState(appPod({}), null).reason).toContain('What a restart does is unknown');
      expect(podMeshState(appPod({}, enrolled), labelled({})).mode).toBe('ambient');
      expect(podMeshState(appPod({}, pending), labelled({}))).toMatchObject({
        note: 'ambient-pending',
      });
      const injected = podMeshState(
        appPod({}, enrolled),
        labelled({ 'istio-injection': 'enabled' }),
        withDefaultTag
      );
      expect(injected.mode).toBe('ambient');
      expect(injected.reason).toContain('a restart would inject a sidecar, which takes precedence');
      // A stopped injector's rejection and the pod's own opt-out still show.
      const optedOut = podMeshState(
        appPod({ 'sidecar.istio.io/inject': 'false' }, enrolled),
        labelled({ 'istio-injection': 'enabled' }),
        withDefaultTag
      );
      expect(optedOut.reason).toContain('it opts out of injection');
      const rejected = podMeshState(
        appPod({}, enrolled),
        labelled({ 'istio.io/rev': '1-29' }),
        withStoppedRevision
      );
      expect(rejected.mode).toBe('ambient');
      expect(rejected.reason).toContain('a restarted pod would be rejected');
    });

    const withStatus = (
      status: Record<string, unknown>,
      annotations: Record<string, string> = {}
    ) =>
      asObj({
        metadata: { name: 'app', namespace: 'apps', labels: {}, annotations },
        spec: { containers: [] },
        status,
      });

    // istio-cni releases finished pods and drops the mark (informers.go).
    it('does not warn about a finished pod istio-cni released', () => {
      const ambientNs = labelled({ 'istio.io/dataplane-mode': 'ambient' });
      for (const phase of ['Succeeded', 'Failed']) {
        const state = podMeshState(withStatus({ phase, podIP: '10.0.0.1' }), ambientNs);
        expect(state).toMatchObject({ mode: 'out-of-mesh', note: 'finished' });
        expect(state.reason).toContain('has finished');
      }
      // A finished pod's sidecar no longer runs either.
      const sidecarJob = asObj({
        metadata: { name: 'job', namespace: 'apps' },
        spec: { containers: [{ name: 'app' }, { name: 'istio-proxy' }] },
        status: { phase: 'Succeeded' },
      });
      expect(podMeshState(sidecarJob, labelled({ 'istio-injection': 'enabled' })).mode).toBe(
        'out-of-mesh'
      );
    });

    // The webhook picks pods by label, so a stopped one rejects them whatever
    // istiod would make of the value (objectSelector NotIn [false]).
    it('adds the istiod 1.26 note only when a restart would inject', () => {
      const no = { 'sidecar.istio.io/inject': 'no' };
      const injectNs = labelled({ 'istio-injection': 'enabled' });
      expect(podMeshState(appPod(no), injectNs, withDefaultTag).reason).toContain(
        'restart required? not if istiod is 1.26 or earlier'
      );
      for (const pod of [appPod(no), appPod(no, enrolled)]) {
        const state = podMeshState(pod, labelled({ 'istio.io/rev': '1-29' }), withStoppedRevision);
        expect(state.reason).toContain('a restarted pod would be rejected');
        expect(state.reason).not.toContain('1.26');
      }
      expect(podMeshState(appPod(no, enrolled), injectNs, withDefaultTag).reason).toContain(
        'a restart would inject a sidecar, which takes precedence, unless istiod is 1.26'
      );
    });

    it('does not promise a restart outcome while the injectors are still loading', () => {
      const state = podMeshState(
        appPod({ 'istio.io/dataplane-mode': 'ambient' }, enrolled),
        labelled({ 'istio-injection': 'enabled' }),
        { loading: true, injectors: [] }
      );
      expect(state.mode).toBe('ambient');
      expect(state.reason).toContain('whether a restart gives it a sidecar is still being checked');
    });

    // istio-cni leaves its mark when ztunnel or istio-cni is removed.
    // Uninstalling ztunnel leaves the pod's redirection, so it stays in
    // ambient and its connections fail.
    it('warns about an enrolled pod when no ztunnel runs', () => {
      const ambientNs = labelled({ 'istio.io/dataplane-mode': 'ambient' });
      const gone = podMeshState(appPod({}, enrolled), ambientNs, null, 'missing');
      expect(gone).toMatchObject({ mode: 'ambient', note: 'no-ztunnel' });
      expect(gone.reason).toContain('no ztunnel DaemonSet was found in the cluster');
      expect(gone.reason).toContain('its connections fail');
      expect(meshBadgeText(gone, 'Ambient')).toEqual({
        label: 'Ambient, no ztunnel',
        tone: 'warning',
      });
      for (const ztunnel of ['found', 'unknown', undefined] as const) {
        const state = podMeshState(appPod({}, enrolled), ambientNs, null, ztunnel);
        expect(state.mode).toBe('ambient');
        expect(state.note).toBeUndefined();
        expect(meshBadgeText(state, 'Ambient').tone).toBe('mode');
      }
      expect(podMeshState(appPod({}, enrolled), ambientNs, null, 'unknown').reason).toContain(
        'whether a ztunnel still runs could not be checked'
      );
      expect(podMeshState(appPod({}, enrolled), ambientNs, null, 'found').reason).not.toContain(
        'could not be checked'
      );
    });

    // istio-cni drops the mark once it takes the pod out; until then ztunnel
    // still captures it, as the Traffic Map says.
    it('keeps a pod relabelled none in ambient until istio-cni drops its mark', () => {
      const optOut = { 'istio.io/dataplane-mode': 'none' };
      const leaving = podMeshState(appPod(optOut, enrolled), labelled({}));
      expect(leaving.mode).toBe('ambient');
      expect(leaving.reason).toContain('istio-cni has not removed it from ambient yet');
      expect(podMeshState(appPod(optOut), labelled({})).mode).toBe('out-of-mesh');
    });

    it('warns the same way when no ztunnel Pod is ready', () => {
      const ambientNs = labelled({ 'istio.io/dataplane-mode': 'ambient' });
      const stuck = podMeshState(appPod({}, enrolled), ambientNs, null, 'not-ready');
      expect(stuck).toMatchObject({ mode: 'ambient', note: 'no-ztunnel' });
      expect(stuck.reason).toContain('the ztunnel DaemonSet reports no ready Pod');
    });

    // Reading is not failing.
    it('says the ztunnel check is still running while it loads', () => {
      const ambientNs = labelled({ 'istio.io/dataplane-mode': 'ambient' });
      const state = podMeshState(appPod({}, enrolled), ambientNs, null, 'checking');
      expect(state.reason).toContain('whether a ztunnel still runs is still being checked');
      expect(state.reason).not.toContain('could not be checked');
    });

    it('says first that no ztunnel runs when the workload pods differ', () => {
      const ambientNs = labelled({ 'istio.io/dataplane-mode': 'ambient' });
      const sidecar = asObj({
        metadata: { name: 's', namespace: 'apps', labels: {}, annotations: {} },
        spec: { containers: [{ name: 'app' }, { name: 'istio-proxy' }] },
        status: { phase: 'Running', podIP: '10.0.0.3' },
      });
      const state = workloadMeshState(
        [sidecar, sidecar, appPod({}, enrolled)],
        ambientNs,
        null,
        'missing'
      )!;
      expect(state).toMatchObject({ mode: 'sidecar', note: 'no-ztunnel', share: '2/3' });
      expect(
        state.reason.startsWith(
          '1 of 3 pods is redirected to ztunnel, but no ztunnel DaemonSet was found'
        )
      ).toBe(true);
    });

    it('carries a missing ztunnel to the workload', () => {
      const ambientNs = labelled({ 'istio.io/dataplane-mode': 'ambient' });
      const pods = [appPod({}, enrolled), appPod({}, enrolled)];
      const state = workloadMeshState(pods, ambientNs, null, 'missing');
      expect(state).toMatchObject({ mode: 'ambient', note: 'no-ztunnel' });
      expect(meshBadgeText(state!, 'Ambient').tone).toBe('warning');
    });

    it('names a workload Not started or Finished only when every pod is', () => {
      const plain = labelled({});
      const waiting = withStatus({ phase: 'Pending' });
      const running = withStatus({ phase: 'Running', podIP: '10.0.0.1' });
      for (const pods of [
        [running, waiting],
        [waiting, running],
      ]) {
        const mixed = workloadMeshState(pods, plain)!;
        expect(mixed.mode).toBe('out-of-mesh');
        expect(mixed.note).toBeUndefined();
      }
      const all = workloadMeshState([waiting, withStatus({ phase: 'Pending' })], plain)!;
      expect(all.note).toBe('not-started');
      expect(all.reason.startsWith('all 2 pods: ')).toBe(true);
    });

    // "all N pods" holds only when every pod gives the same reason.
    it('gives one pod as an example when the reasons differ', () => {
      const state = workloadMeshState(
        [appPod({}), appPod({ 'istio.io/dataplane-mode': 'none' })],
        labelled({})
      )!;
      expect(state.mode).toBe('out-of-mesh');
      expect(state.reason.startsWith('for example: ')).toBe(true);
    });

    it('names a finished pod, sidecar or not, Finished', () => {
      const job = asObj({
        metadata: { name: 'job', namespace: 'apps' },
        spec: { containers: [{ name: 'app' }, { name: 'istio-proxy' }] },
        status: { phase: 'Failed' },
      });
      const state = podMeshState(job, labelled({ 'istio-injection': 'enabled' }));
      expect(state).toMatchObject({ mode: 'out-of-mesh', note: 'finished' });
      expect(meshBadgeText(state, 'Out of mesh').label).toBe('Finished');
    });

    it('names a pod out of the mesh that has not started Not started, as the Traffic Map does', () => {
      const state = podMeshState(withStatus({ phase: 'Pending' }), labelled({}));
      expect(state).toMatchObject({ mode: 'out-of-mesh', note: 'not-started' });
    });

    // Before 1.25 istio-cni also wrote enabled when no ztunnel took the pod.
    it('says what enabled meant before Istio 1.25', () => {
      expect(podMeshState(appPod({}, enrolled), null).reason).toContain(
        'on Istio 1.24 and earlier, also set when no ztunnel took it'
      );
    });

    // A pod istio-cni redirected before its network came up cannot start.
    it('says a pending pod with no IP yet cannot start', () => {
      const ambientNs = labelled({ 'istio.io/dataplane-mode': 'ambient' });
      const state = podMeshState(withStatus({ phase: 'Pending' }, pending), ambientNs);
      expect(state).toMatchObject({ mode: 'out-of-mesh', note: 'ambient-pending' });
      expect(state.reason).toContain('so it cannot start until one does');
    });

    // Injection does not look at the ambient label, so a restart takes the pod out.
    it('says a restart gives a pod labelled for ambient a sidecar', () => {
      const state = podMeshState(
        appPod({ 'istio.io/dataplane-mode': 'ambient' }, enrolled),
        labelled({ 'istio-injection': 'enabled' }),
        withDefaultTag
      );
      expect(state.mode).toBe('ambient');
      expect(state.reason).toMatch(
        /^pod labelled istio.io\/dataplane-mode=ambient; .*; a restart would inject a sidecar/
      );
    });

    // Istio 1.21 and earlier read this value as an opt-out (pkg/config/constants).
    it('warns about a pod annotated redirection=disabled, an opt-out only on Istio 1.21', () => {
      const state = podMeshState(
        appPod({}, { 'ambient.istio.io/redirection': 'disabled' }),
        labelled({ 'istio.io/dataplane-mode': 'ambient' })
      );
      expect(state.mode).toBe('out-of-mesh');
      // On 1.22 and later the value means only "not captured".
      expect(state.note).toBe('not-captured');
      expect(state.reason).toContain('an opt-out on Istio 1.21 and earlier');
    });

    // istio-cni captures a pod once its network exists.
    it('does not warn about a pod that has not started yet', () => {
      const ambientNs = labelled({ 'istio.io/dataplane-mode': 'ambient' });
      const waiting = podMeshState(withStatus({ phase: 'Pending' }), ambientNs);
      expect(waiting.mode).toBe('unknown');
      expect(waiting.reason).toContain('has not started yet');
      expect(waiting.note).toBe('not-started');
      expect(
        podMeshState(withStatus({ phase: 'Running', podIP: '10.0.0.1' }), ambientNs)
      ).toMatchObject({ mode: 'out-of-mesh', note: 'not-captured' });
    });

    // istiod reads the label whenever the pod has one (injectRequired).
    it('reads the injection label before the annotation', () => {
      const injectNs = labelled({ 'istio-injection': 'enabled' });
      const state = podMeshState(
        appPod({ 'sidecar.istio.io/inject': 'true' }, { 'sidecar.istio.io/inject': 'false' }),
        injectNs,
        withDefaultTag
      );
      expect(state).toMatchObject({ mode: 'out-of-mesh' });
      expect(state.reason).toBe(
        'namespace enables injection but this pod has no sidecar (restart required?)'
      );
    });

    it('calls a pod with no sidecar and no mark out of the mesh when the namespace cannot be read', () => {
      expect(podMeshState(plainPod(), null).mode).toBe('out-of-mesh');
    });

    it('leaves an opted-out pod in a sidecar namespace out of the mesh', () => {
      const pod = asObj({
        metadata: {
          name: 'app',
          namespace: 'apps',
          annotations: { 'sidecar.istio.io/inject': 'false' },
        },
        spec: { containers: [] },
      });
      const state = podMeshState(pod, labelled({ 'istio-injection': 'enabled' }), withDefaultTag);
      expect(state).toMatchObject({ mode: 'out-of-mesh' });
      expect(state.reason).toContain('injection disabled on the pod');
    });

    it('reads an injection opt-out given as a pod label too', () => {
      const pod = asObj({
        metadata: {
          name: 'app',
          namespace: 'apps',
          labels: { 'sidecar.istio.io/inject': 'false' },
        },
        spec: { containers: [] },
      });
      const state = podMeshState(
        pod,
        labelled({ 'istio.io/dataplane-mode': 'ambient', 'istio-injection': 'enabled' }),
        withDefaultTag
      );
      expect(state.reason).toContain('opts out of injection');
    });
  });

  it('reads dataplane-mode=none with istio.io/rev=default as sidecar while injected', () => {
    const state = namespaceMeshState(
      labelled({ 'istio.io/dataplane-mode': 'none', 'istio.io/rev': 'default' }),
      withDefaultTag
    );
    expect(state.mode).toBe('sidecar');
  });

  it('keeps dataplane-mode=none out of the mesh when injection is switched off', () => {
    expect(
      namespaceMeshState(
        labelled({ 'istio.io/dataplane-mode': 'none', 'istio-injection': 'disabled' })
      ).mode
    ).toBe('out-of-mesh');
  });

  it('flags only a namespace with both labels as having ambient pods', () => {
    expect(
      namespaceMeshState(labelled({ 'istio-injection': 'enabled' }), withDefaultTag).ambientIgnored
    ).toBeUndefined();
    expect(
      namespaceMeshState(
        labelled({ 'istio.io/dataplane-mode': 'ambient', 'istio-injection': 'enabled' }),
        unreadable
      )
    ).toMatchObject({ mode: 'sidecar', injectorUnverified: true, ambientIgnored: true });
  });

  // istio-cni cannot redirect a network namespace the pod does not own.
  it.each([
    ['an ambient namespace', { 'istio.io/dataplane-mode': 'ambient' }, {}],
    ['its own ambient label', {}, { 'istio.io/dataplane-mode': 'ambient' }],
  ])('leaves a host-network pod out of the mesh despite %s', (_label, nsLabels, podLabels) => {
    const pod = asObj({
      metadata: { name: 'app', namespace: 'apps', labels: podLabels },
      spec: { hostNetwork: true, containers: [] },
    });
    const state = podMeshState(pod, labelled(nsLabels));
    expect(state.mode).toBe('out-of-mesh');
    expect(state.reason).toContain('host-network');
  });

  it('passes the injectors through to a workload’s pods', () => {
    const state = workloadMeshState([plainPod()], revDefault, withoutDefaultTag);
    expect(state?.reason).toContain('no sidecar injector webhook selects');
  });
});

const pod = (match: string) => pods.find(p => p.metadata.name.includes(match));

// sidecarInjectorWebhook.enableNamespacesByDefault: the auto. webhook injects
// every namespace without an injection label.
describe('namespaceMeshState with the auto. webhook of enableNamespacesByDefault', () => {
  const named = (name: string, labels: Record<string, string> = {}) =>
    asObj({ metadata: { name, labels: { 'kubernetes.io/metadata.name': name, ...labels } } });
  const apps = named('apps');
  const stopped: InjectorState = {
    loading: false,
    injectors: withBackends(
      namespaceInjectors(namespacesByDefault('istiod-1-29').map(jsonData => ({ jsonData }))),
      [istiodService('1-29')],
      [istiodDeployment('1-29', 0)],
      [istiodSlice('1-29')]
    ),
  };

  it('reads a namespace without injection labels as sidecar', () => {
    expect(namespaceMeshState(apps, withNamespacesByDefault)).toEqual({
      mode: 'sidecar',
      reason:
        'no Istio namespace labels; sidecar injector webhook auto.sidecar-injector.istio.io selects namespaces without them (enableNamespacesByDefault)',
    });
  });

  // Injection does not read the data plane label, so new pods get a sidecar.
  it('ignores dataplane-mode=ambient there, as injection does', () => {
    const state = namespaceMeshState(
      named('apps', { 'istio.io/dataplane-mode': 'ambient' }),
      withNamespacesByDefault
    );
    expect(state).toMatchObject({ mode: 'sidecar', ambientIgnored: true });
    expect(state.reason).toContain('istio.io/dataplane-mode=ambient is ignored');
  });

  it('keeps out what auto. does not select, and waits for the webhooks', () => {
    const out = { mode: 'out-of-mesh', reason: 'no Istio namespace labels' };
    expect(namespaceMeshState(named('kube-system'), withNamespacesByDefault)).toEqual(out);
    expect(namespaceMeshState(apps, withDefaultTag)).toEqual(out);
    expect(namespaceMeshState(apps, { loading: true, injectors: [] })).toEqual(out);
    expect(namespaceMeshState(apps, unreadable)).toEqual(out);
    expect(namespaceMeshState(apps)).toEqual(out);
    expect(
      namespaceMeshState(named('apps', { 'istio-injection': 'disabled' }), withNamespacesByDefault)
    ).toEqual({ mode: 'out-of-mesh', reason: 'namespace labelled istio-injection=disabled' });
  });

  it('warns when the istiod behind auto. is stopped', () => {
    const state = namespaceMeshState(apps, stopped);
    expect(state).toMatchObject({
      mode: 'sidecar',
      injectorStopped: ['istio-system/istiod-1-29'],
    });
    expect(state.reason).toBe(
      'no Istio namespace labels; sidecar injector webhook auto.sidecar-injector.istio.io selects namespaces without them (enableNamespacesByDefault), but sidecar injectors that select it call istio-system/istiod-1-29, which is scaled to zero, so new pods matching any of their object selectors (!sidecar.istio.io/inject, !istio.io/rev; sidecar.istio.io/inject in (true), !istio.io/rev) are rejected'
    );
  });

  it('says a pod without a sidecar needs a restart', () => {
    const state = podMeshState(
      asObj({ metadata: { name: 'app', namespace: 'apps' }, spec: { containers: [] } }),
      apps,
      withNamespacesByDefault
    );
    expect(state).toEqual({
      mode: 'out-of-mesh',
      reason: 'namespace is injected by default but this pod has no sidecar (restart required?)',
    });
    const optedIn = asObj({
      metadata: { name: 'app', namespace: 'apps', labels: { 'sidecar.istio.io/inject': 'true' } },
      spec: { containers: [] },
    });
    // The object. webhook beside auto. takes it and calls the same istiod.
    expect(podMeshState(optedIn, apps, stopped).reason).toBe(
      "namespace is injected by default but this pod has no sidecar, and a restarted pod would be rejected while a sidecar injector's istiod is scaled to zero"
    );
  });
});

describe('istioInfraRole', () => {
  it('recognises ztunnel, which runs a container named istio-proxy', () => {
    expect(istioInfraRole(asObj(pod('ztunnel')))).toBe('Istio ztunnel');
  });

  it('recognises a waypoint proxy by its managed-gateway labels', () => {
    expect(istioInfraRole(asObj(pod('waypoint')))).toBe('waypoint proxy');
  });

  // istiod marks a waypoint's Pods by its controller, whatever the class is called.
  it('recognises a waypoint of a custom GatewayClass by its controller label', () => {
    const proxy = (managed: string) =>
      asObj({
        metadata: {
          name: 'p',
          namespace: 'shop',
          labels: {
            'gateway.istio.io/managed': managed,
            'gateway.networking.k8s.io/gateway-class-name': 'custom-waypoint',
          },
        },
      });
    expect(istioInfraRole(proxy('istio.io-mesh-controller'))).toBe('waypoint proxy');
    expect(istioInfraRole(proxy('istio.io-gateway-controller'))).toBe('Istio gateway proxy');
  });

  it('recognises the control plane and the CNI installer', () => {
    expect(istioInfraRole(asObj(pod('istiod')))).toBe('Istio istiod');
    expect(istioInfraRole(asObj(pod('istio-cni')))).toBe('Istio istio-cni');
  });

  it('does not claim ordinary application pods', () => {
    expect(istioInfraRole(asObj(pod('reviews')))).toBeUndefined();
    expect(istioInfraRole(asObj(pod('orders')))).toBeUndefined();
  });
});

describe('injectionOptedOut', () => {
  const key = 'sidecar.istio.io/inject';
  it('reads the label when present, whatever its value, and the annotation only otherwise', () => {
    expect(injectionOptedOut({}, { [key]: 'false' })).toBe(true);
    expect(injectionOptedOut({ [key]: 'false' }, {})).toBe(true);
    expect(injectionOptedOut({ [key]: 'true' }, { [key]: 'false' })).toBe(false);
    // An empty or invalid label falls back to the namespace default, not to the annotation.
    expect(injectionOptedOut({ [key]: '' }, { [key]: 'false' })).toBe(false);
    expect(injectionOptedOut({ [key]: 'no' }, { [key]: 'false' })).toBe(false);
    expect(injectionOptedOut({ [key]: 'false' }, { [key]: 'true' })).toBe(true);
  });

  // istiod 1.26 and earlier took any non-empty value but y, yes, true or on as opting
  // out (inject.go at 1.26.0); 1.27 and later fall back to the default.
  it('says when only an older istiod reads the value as opting out', () => {
    expect(injectionValueCaveat({ [key]: 'no' }, {})).toContain(
      'istiod is 1.26 or earlier, which reads sidecar.istio.io/inject=no as opting out'
    );
    expect(injectionValueCaveat({}, { [key]: 'off' })).toContain('inject=off');
    for (const value of ['true', 'false', '', 'yes', 'On', 'Y']) {
      expect(injectionValueCaveat({ [key]: value }, {})).toBe('');
    }
    expect(injectionValueCaveat({}, {})).toBe('');
    // istiod after 1.32 reads only the label (injectRequired on istio main).
    expect(injectionAnnotationCaveat({}, { [key]: 'false' })).toBe(
      'istiod is newer than 1.32, which reads only the label'
    );
    expect(injectionAnnotationCaveat({ [key]: 'false' }, { [key]: 'false' })).toBe('');
    expect(injectionAnnotationCaveat({}, { [key]: 'true' })).toBe('');
    const state = podMeshState(
      asObj({
        metadata: { name: 'app', namespace: 'apps', labels: { [key]: 'no' } },
        spec: { containers: [] },
      }),
      labelled({ 'istio-injection': 'enabled' }),
      withDefaultTag
    );
    expect(state.reason).toBe(
      'namespace enables injection but this pod has no sidecar (restart required? not if istiod is 1.26 or earlier, which reads sidecar.istio.io/inject=no as opting out)'
    );
  });
});

describe('meshBadgeText for a pod that has not started', () => {
  // The Traffic Map calls it "not started" too.
  it('says Not started', () => {
    expect(
      meshBadgeText({ mode: 'unknown', reason: 'r', note: 'not-started' }, 'Unknown').label
    ).toBe('Not started');
  });
});

describe('meshBadgeText', () => {
  it('names a pending pod and warns for any pod not captured or rejected', () => {
    expect(meshBadgeText({ mode: 'ambient', reason: '' }, 'Ambient')).toEqual({
      label: 'Ambient',
      tone: 'mode',
    });
    expect(
      meshBadgeText({ mode: 'out-of-mesh', reason: '', note: 'ambient-pending' }, 'Out of mesh')
    ).toEqual({ label: 'Ambient pending', tone: 'warning' });
    expect(
      meshBadgeText({ mode: 'out-of-mesh', reason: '', note: 'not-captured' }, 'Out of mesh')
    ).toEqual({ label: 'Out of mesh', tone: 'warning' });
    expect(
      meshBadgeText(
        { mode: 'ambient', reason: '', share: '1/2', note: 'ambient-pending' },
        'Ambient'
      )
    ).toEqual({ label: 'Ambient 1/2', tone: 'warning' });
    expect(
      meshBadgeText(
        { mode: 'sidecar', reason: '', injectorStopped: ['istio-system/istiod'] },
        'Sidecar'
      ).tone
    ).toBe('warning');
  });
});

describe('ambientCaptureOf', () => {
  const at = (value?: string) =>
    asObj({
      metadata: {
        name: 'p',
        namespace: 'apps',
        annotations: value === undefined ? {} : { 'ambient.istio.io/redirection': value },
      },
    });
  it('takes only enabled and pending, anything else as not captured', () => {
    expect(ambientCaptureOf(at('enabled'))).toBe('enabled');
    expect(ambientCaptureOf(at('pending'))).toBe('pending');
    expect(ambientCaptureOf(at('disabled'))).toBe('none');
    expect(ambientCaptureOf(at())).toBe('none');
    expect(ambientCaptureOf(null)).toBe('none');
  });
});

describe('podMode', () => {
  const plain = (spec: any, annotations = {}) =>
    asObj({ metadata: { name: 'p', namespace: 'apps', annotations }, spec });

  it('names a waypoint or a gateway, which run an istio-proxy container, before a sidecar', () => {
    expect(podMode(asObj(pod('waypoint')))).toBe('waypoint proxy');
    expect(podMode(asObj(pod('ztunnel')))).toBe('Istio ztunnel');
  });

  it('tells a sidecar, a native sidecar, ambient and the rest apart', () => {
    expect(podMode(plain({ containers: [{ name: 'istio-proxy' }] }))).toBe('sidecar');
    const native = { initContainers: [{ name: 'istio-proxy', restartPolicy: 'Always' }] };
    expect(podMode(plain(native))).toBe('sidecar');
    expect(podMode(asObj(pod('orders')))).toBe('ambient');
    expect(podMode(plain({ containers: [{ name: 'app' }] }))).toBe('not in the mesh');
    expect(
      podMode(
        plain({ containers: [{ name: 'app' }] }, { 'ambient.istio.io/redirection': 'pending' })
      )
    ).toBe('ambient pending');
    expect(
      podMode(asObj({ metadata: { name: 'p' }, spec: {}, status: { phase: 'Pending' } }))
    ).toBe('not started');
  });
});

describe('podMeshState', () => {
  // Regression: ztunnel and waypoint pods both run an `istio-proxy` container,
  // so sniffing containers alone labelled them "Sidecar" on an ambient cluster.
  it('classifies ztunnel as Istio infrastructure, not a sidecar workload', () => {
    const state = podMeshState(asObj(pod('ztunnel')), asObj(ns('istio-system')));
    expect(state.mode).toBe('infra');
    expect(state.reason).toContain('ztunnel');
  });

  it('classifies a waypoint proxy as infrastructure, not a sidecar workload', () => {
    const state = podMeshState(asObj(pod('waypoint')), asObj(ns('legacy')));
    expect(state.mode).toBe('infra');
    expect(state.reason).toContain('waypoint');
  });

  it('classifies istiod and the CNI installer as infrastructure', () => {
    expect(podMeshState(asObj(pod('istiod')), asObj(ns('istio-system'))).mode).toBe('infra');
    expect(podMeshState(asObj(pod('istio-cni')), asObj(ns('istio-system'))).mode).toBe('infra');
  });

  it('still reports sidecar for a real injected workload carrying dataplane-mode=none', () => {
    // Istio stamps dataplane-mode=none onto injected pods to keep them out of
    // ambient, so that label must not be treated as an opt-out on its own.
    const injected = asObj({
      metadata: { name: 'app', namespace: 'legacy', labels: { 'istio.io/dataplane-mode': 'none' } },
      spec: { containers: [{ name: 'app' }, { name: 'istio-proxy' }] },
    });
    expect(podMeshState(injected, asObj(ns('legacy'))).mode).toBe('sidecar');
  });

  it('reports ambient for an uninjected pod in an ambient namespace', () => {
    const pod = pods.find(p => p.metadata.namespace === 'shop');
    expect(pod).toBeDefined();
    const state = podMeshState(asObj(pod), asObj(ns('shop')));
    expect(state.mode).toBe('ambient');
  });

  it('reports sidecar when an istio-proxy container is present', () => {
    const fake = asObj({
      metadata: { name: 'p', namespace: 'legacy' },
      spec: { containers: [{ name: 'app' }, { name: 'istio-proxy' }] },
    });
    expect(podMeshState(fake, asObj(ns('legacy'))).mode).toBe('sidecar');
  });

  it('reports sidecar when istio-proxy runs as a native sidecar init container', () => {
    const fake = asObj({
      metadata: { name: 'p', namespace: 'legacy' },
      spec: {
        initContainers: [{ name: 'istio-init' }, { name: 'istio-proxy', restartPolicy: 'Always' }],
        containers: [{ name: 'app' }],
      },
    });
    expect(podMeshState(fake, asObj(ns('legacy'))).mode).toBe('sidecar');
  });

  it('does not treat a non-restartable istio-proxy init container as a sidecar', () => {
    const fake = asObj({
      metadata: { name: 'p', namespace: 'legacy' },
      spec: { initContainers: [{ name: 'istio-proxy' }], containers: [{ name: 'app' }] },
    });
    expect(podMeshState(fake, asObj(ns('legacy'))).mode).toBe('out-of-mesh');
  });

  it('finds the proxy container of a native sidecar, so its image can be shown', () => {
    const fake = asObj({
      metadata: { name: 'p', namespace: 'legacy' },
      spec: {
        initContainers: [{ name: 'istio-proxy', image: 'proxyv2:1.30.1', restartPolicy: 'Always' }],
        containers: [{ name: 'app' }],
      },
    });
    expect(proxyContainer(fake)?.image).toBe('proxyv2:1.30.1');
  });

  it('flags a pod in an injection-enabled namespace that has no sidecar', () => {
    const fake = asObj({
      metadata: { name: 'p', namespace: 'legacy' },
      spec: { containers: [{ name: 'app' }] },
    });
    const state = podMeshState(fake, asObj(ns('legacy')));
    expect(state.mode).toBe('out-of-mesh');
    expect(state.reason).toContain('restart');
  });

  it('does not ask for a restart of a host-network pod, which the injector skips', () => {
    const fake = asObj({
      metadata: { name: 'p', namespace: 'legacy' },
      spec: { hostNetwork: true, containers: [{ name: 'app' }] },
    });
    const state = podMeshState(fake, asObj(ns('legacy')));
    expect(state.mode).toBe('out-of-mesh');
    expect(state.reason).toContain('host-network');
    expect(state.reason).not.toContain('restart');
  });

  it('honours a pod-level opt-out of ambient', () => {
    const fake = asObj({
      metadata: { name: 'p', namespace: 'shop', labels: { 'istio.io/dataplane-mode': 'none' } },
      spec: { containers: [{ name: 'app' }] },
    });
    expect(podMeshState(fake, asObj(ns('shop'))).mode).toBe('out-of-mesh');
  });
});

describe('resolveWaypoint', () => {
  it('inherits the namespace default waypoint', () => {
    const binding = resolveWaypoint(asObj(svc('reviews')), asObj(ns('shop')));
    expect(binding.name).toBe('shop-waypoint');
    expect(binding.source).toBe('namespace');
    expect(binding.disabled).toBe(false);
  });

  it('honours an object-level opt-out that overrides the namespace default', () => {
    const binding = resolveWaypoint(asObj(svc('orders')), asObj(ns('shop')));
    expect(binding.disabled).toBe(true);
    expect(binding.source).toBe('object');
    expect(binding.name).toBeUndefined();
  });

  it('returns no binding for a namespace without the label', () => {
    expect(resolveWaypoint(asObj(ns('nomesh')), asObj(ns('nomesh'))).name).toBeUndefined();
  });
});

describe('waypoint fixtures', () => {
  it('captured both waypoint Gateways', () => {
    expect(waypoints.map(w => w.metadata.name).sort()).toEqual([
      'orphan-waypoint',
      'shop-waypoint',
    ]);
    waypoints.forEach(w => expect(w.spec.gatewayClassName).toBe('istio-waypoint'));
  });
});

describe('parseHost', () => {
  it('parses a fully qualified cluster host', () => {
    const p = parseHost('reviews.shop.svc.cluster.local');
    expect(p).toMatchObject({ serviceName: 'reviews', namespace: 'shop', isClusterLocal: true });
  });

  it('resolves a short name against the resource namespace', () => {
    expect(parseHost('reviews', 'shop')).toMatchObject({
      serviceName: 'reviews',
      namespace: 'shop',
    });
  });

  it('treats a public domain as external, not name.namespace', () => {
    expect(parseHost('payments.example.com').isClusterLocal).toBe(false);
    expect(parseHost('api.com').isClusterLocal).toBe(false);
  });

  it('extracts the namespace scope from the ns/host form', () => {
    expect(parseHost('istio-system/*')).toMatchObject({ scope: 'istio-system', isWildcard: true });
  });

  it('marks wildcards', () => {
    expect(parseHost('*.example.com').isWildcard).toBe(true);
  });
});

describe('hostMatchesService', () => {
  it('matches the real DestinationRule host to its Service', () => {
    expect(hostMatchesService('reviews.shop.svc.cluster.local', 'reviews', 'shop')).toBe(true);
  });

  it('matches a short host against the rule namespace', () => {
    expect(hostMatchesService('reviews', 'reviews', 'shop', 'shop')).toBe(true);
  });

  it('does not match a different namespace', () => {
    expect(hostMatchesService('reviews.other.svc.cluster.local', 'reviews', 'shop')).toBe(false);
  });

  it('matches "*"', () => {
    expect(hostMatchesService('*', 'reviews', 'shop')).toBe(true);
  });

  it('matches a suffix wildcard', () => {
    expect(hostMatchesService('*.shop.svc.cluster.local', 'reviews', 'shop')).toBe(true);
  });

  // The `ns/host` form Sidecar egress uses restricts which namespace the host
  // may resolve in. Stripping the prefix instead of honouring it made a host
  // scoped to one namespace match Services in every namespace.
  it('honours a namespace scope that matches', () => {
    expect(hostMatchesService('shop/*.shop.svc.cluster.local', 'reviews', 'shop')).toBe(true);
  });

  it('rejects a host scoped to a different namespace', () => {
    expect(hostMatchesService('other/*.shop.svc.cluster.local', 'reviews', 'shop')).toBe(false);
    expect(hostMatchesService('other/reviews.shop.svc.cluster.local', 'reviews', 'shop')).toBe(
      false
    );
  });

  it('treats the "*" scope as any namespace', () => {
    expect(hostMatchesService('*/reviews.shop.svc.cluster.local', 'reviews', 'shop')).toBe(true);
  });

  it('resolves the "." scope against the namespace declaring the host', () => {
    expect(hostMatchesService('./reviews', 'reviews', 'shop', 'shop')).toBe(true);
    expect(hostMatchesService('./reviews.shop.svc.cluster.local', 'reviews', 'shop', 'other')).toBe(
      false
    );
  });

  it('builds the canonical FQDN', () => {
    expect(serviceFqdn('reviews', 'shop')).toBe('reviews.shop.svc.cluster.local');
  });
});

describe('namespaceOf', () => {
  const nsIn = (cluster: string, name: string) => ({ cluster, metadata: { name } } as any);
  const podIn = (cluster: string, namespace: string) =>
    ({ cluster, metadata: { name: 'p', namespace } } as any);

  it('takes the namespace of the same cluster, in a multi-cluster view', () => {
    const a = nsIn('a', 'shop');
    const b = nsIn('b', 'shop');
    expect(namespaceOf(podIn('b', 'shop'), [a, b])).toBe(b);
  });

  it('is null when the namespace is not listed yet', () => {
    expect(namespaceOf(podIn('a', 'shop'), null)).toBeNull();
    expect(namespaceOf(podIn('a', 'shop'), [nsIn('a', 'other')])).toBeNull();
  });
});

describe('workloadPods', () => {
  const workload = (selector: any, namespace = 'legacy') =>
    asObj({ metadata: { name: 'w', namespace }, spec: { selector } });
  const labelled = (namespace: string, labels: Record<string, string>) =>
    asObj({ metadata: { name: 'p', namespace, labels }, spec: {} });

  it('takes the pods its selector matches, in its own namespace only', () => {
    const mine = labelled('legacy', { app: 'web', extra: 'x' });
    const otherApp = labelled('legacy', { app: 'api' });
    const otherNamespace = labelled('shop', { app: 'web' });
    expect(
      workloadPods(workload({ matchLabels: { app: 'web' } }), [mine, otherApp, otherNamespace]).pods
    ).toEqual([mine]);
  });

  it('reads the whole selector, matchExpressions included', () => {
    const stable = labelled('legacy', { app: 'web', track: 'stable' });
    const canary = labelled('legacy', { app: 'web', track: 'canary' });
    const w = workload({
      matchLabels: { app: 'web' },
      matchExpressions: [{ key: 'track', operator: 'In', values: ['stable'] }],
    });
    expect(workloadPods(w, [stable, canary]).pods).toEqual([stable]);
    expect(
      workloadPods(workload({ matchExpressions: [{ key: 'track', operator: 'Exists' }] }), [stable])
        .pods
    ).toEqual([stable]);
    expect(workloadPods(workload({}), [stable]).pods).toEqual([]);
  });

  it('takes the pods of its own cluster only, in a multi-cluster view', () => {
    const inCluster = (cluster: string, obj: any) => ({ ...obj, cluster });
    const mine = inCluster('a', labelled('legacy', { app: 'web' }));
    const twin = inCluster('b', labelled('legacy', { app: 'web' }));
    const w = inCluster('a', workload({ matchLabels: { app: 'web' } }));
    expect(workloadPods(w, [mine, twin]).pods).toEqual([mine]);
  });

  it('leaves out evicted and completed pods', () => {
    const live = labelled('legacy', { app: 'web' });
    const evicted = asObj({
      metadata: { name: 'gone', namespace: 'legacy', labels: { app: 'web' } },
      spec: {},
      status: { phase: 'Failed' },
    });
    expect(workloadPods(workload({ matchLabels: { app: 'web' } }), [live, evicted]).pods).toEqual([
      live,
    ]);
  });

  describe('by controller', () => {
    const owner = (kind: string, name: string, uid: string, apiVersion = 'apps/v1') => ({
      apiVersion,
      kind,
      name,
      uid,
      controller: true,
    });
    const run = (
      name: string,
      ref?: object,
      labels: Record<string, string> = {},
      cluster?: string
    ) => ({
      ...asObj({
        metadata: {
          name,
          namespace: 'legacy',
          labels: { app: 'web', ...labels },
          ...(ref ? { ownerReferences: [ref] } : {}),
        },
        spec: {},
      }),
      ...(cluster ? { cluster } : {}),
    });
    const owned = (kind: string, uid: string, name = 'web', cluster?: string) => ({
      ...asObj({
        kind,
        metadata: { name, namespace: 'legacy', uid },
        spec: { selector: { matchLabels: { app: 'web' } } },
      }),
      ...(cluster ? { cluster } : {}),
    });
    const replicaSet = (name: string, uid: string, deploymentUid: string, cluster?: string) => ({
      ...asObj({
        metadata: {
          name,
          namespace: 'legacy',
          uid,
          ownerReferences: [owner('Deployment', 'x', deploymentUid)],
        },
      }),
      ...(cluster ? { cluster } : {}),
    });
    const whole = (items: any[]) => ({ items, complete: true });

    it('takes the pods a StatefulSet or Job controls, not those of another controller', () => {
      const mine = run('web-0', owner('StatefulSet', 'web', 's1'));
      const theirs = run('other-0', owner('StatefulSet', 'other', 's2'));
      expect(workloadPods(owned('StatefulSet', 's1'), [mine, theirs], whole([])).pods).toEqual([
        mine,
      ]);
      // Only a Deployment runs pods through a ReplicaSet named after it.
      const viaSet = run('web-abc-1', owner('ReplicaSet', 'web-abc', 'r1'), {
        'pod-template-hash': 'abc',
      });
      expect(workloadPods(owned('StatefulSet', 's1'), [viaSet], whole([])).pods).toEqual([]);
      const job = run('web-abc', owner('Job', 'web', 'j1', 'batch/v1'));
      expect(workloadPods(owned('Job', 'j1'), [job, mine], whole([])).pods).toEqual([job]);
    });

    it('ties a Deployment to its pods through the ReplicaSet that controls them', () => {
      const mine = run('a', owner('ReplicaSet', 'adopted', 'r1'));
      const theirs = run('b', owner('ReplicaSet', 'web-abc', 'r2'), { 'pod-template-hash': 'abc' });
      const sets = whole([replicaSet('adopted', 'r1', 'd1'), replicaSet('web-abc', 'r2', 'd2')]);
      expect(workloadPods(owned('Deployment', 'd1'), [mine, theirs], sets)).toEqual({
        pods: [mine],
        unsure: 0,
      });
    });

    it('does not take a ReplicaSet it cannot see for the Deployment’s, whatever its name', () => {
      // Named as the Deployment controller names its own: still not proof.
      const named = run('a', owner('ReplicaSet', 'web-abc', 'r1'), { 'pod-template-hash': 'abc' });
      const other = run('b', owner('ReplicaSet', 'adopted', 'r9'));
      const notYet = { items: null, complete: false };
      expect(workloadPods(owned('Deployment', 'd1'), [named, other], notYet)).toEqual({
        pods: [],
        unsure: 2,
      });
      // A whole list without them: their ReplicaSets are gone.
      expect(workloadPods(owned('Deployment', 'd1'), [named, other], whole([]))).toEqual({
        pods: [],
        unsure: 0,
      });
      // Listed but adopted by another Deployment.
      const adopted = whole([replicaSet('web-abc', 'r1', 'd2')]);
      expect(workloadPods(owned('Deployment', 'd1'), [named], adopted).pods).toEqual([]);
    });

    it('does not read a ReplicaSet of another cluster or API group', () => {
      const pod = run('a', owner('ReplicaSet', 'adopted', 'r1'), {}, 'a');
      const sets = whole([replicaSet('adopted', 'r1', 'd1', 'b')]);
      expect(workloadPods(owned('Deployment', 'd1', 'web', 'a'), [pod], sets).pods).toEqual([]);
      const foreign = run('b', owner('ReplicaSet', 'web-abc', 'r2', 'example.com/v1'), {
        'pod-template-hash': 'abc',
      });
      expect(workloadPods(owned('Deployment', 'd1'), [foreign], whole([])).pods).toEqual([]);
    });

    it('leaves out a pod no controller has adopted yet', () => {
      expect(workloadPods(owned('ReplicaSet', 'r1'), [run('a')], whole([])).pods).toEqual([]);
    });

    it('says how many pods could not be tied and why', () => {
      expect(unsureOwnerState(1, true)).toEqual({
        mode: 'unknown',
        reason:
          '1 matching pod names a ReplicaSet not listed yet, so whether this Deployment runs it is not known',
      });
      expect(unsureOwnerState(2, false).reason).toBe(
        '2 matching pods name ReplicaSets not readable here, so whether this Deployment runs them is not known'
      );
    });
  });

  it('does not claim every pod when the workload has no selector', () => {
    const any = labelled('legacy', { app: 'web' });
    expect(workloadPods(workload(undefined), [any]).pods).toEqual([]);
    expect(workloadPods(workload({ matchLabels: {} }), [any]).pods).toEqual([]);
  });
});

describe('workloadMeshState', () => {
  const injected = asObj({
    metadata: { name: 'new', namespace: 'legacy' },
    spec: { containers: [{ name: 'app' }, { name: 'istio-proxy' }] },
  });
  const stale = asObj({
    metadata: { name: 'old', namespace: 'legacy' },
    spec: { containers: [{ name: 'app' }] },
  });

  it('reports sidecar when every pod has the proxy', () => {
    const state = workloadMeshState([injected, injected], asObj(ns('legacy')));
    expect(state?.mode).toBe('sidecar');
    expect(state?.share).toBeUndefined();
  });

  // The namespace got istio-injection=enabled after one pod had started.
  it('counts the pods that still have no sidecar instead of claiming sidecar', () => {
    const state = workloadMeshState([injected, stale, injected], asObj(ns('legacy')));
    expect(state?.mode).toBe('sidecar');
    expect(state?.share).toBe('2/3');
    expect(state?.reason).toContain('1 of 3 pods');
    expect(state?.reason).toContain('restart');
  });

  it('agrees with the pod list when no pod was injected', () => {
    const state = workloadMeshState([stale], asObj(ns('legacy')));
    expect(state).toEqual(podMeshState(stale, asObj(ns('legacy'))));
  });

  it('has nothing to say about a workload without pods', () => {
    expect(workloadMeshState([], asObj(ns('legacy')))).toBeUndefined();
  });

  // Whichever pod comes first, one istio-cni has not captured turns the badge
  // into a warning, a pending one (its connections fail) first.
  it('warns when any pod is not captured, whatever the pod order', () => {
    const ambientNs = asObj({
      metadata: { name: 'apps', labels: { 'istio.io/dataplane-mode': 'ambient' } },
    });
    const marked = (name: string, value?: string) =>
      asObj({
        metadata: {
          name,
          namespace: 'apps',
          annotations: value ? { 'ambient.istio.io/redirection': value } : {},
        },
        spec: { containers: [{ name: 'app' }] },
      });
    const captured = marked('a', 'enabled');
    const held = marked('b', 'pending');
    const unmarked = marked('c');
    for (const pods of [
      [unmarked, held],
      [held, unmarked],
    ]) {
      // Not every pod is pending, so the badge does not say "Ambient pending".
      const state = workloadMeshState(pods, ambientNs);
      expect(state?.note).toBe('not-captured');
      expect(state?.reason).toMatch(
        /^2 of 2 pods are meant for ambient but not \(fully\) captured by ztunnel, for example: .*=pending/
      );
    }
    expect(workloadMeshState([held, held], ambientNs)?.note).toBe('ambient-pending');
    const mixed = workloadMeshState([captured, held], ambientNs);
    expect(mixed).toMatchObject({ mode: 'ambient', share: '1/2', note: 'ambient-pending' });
    expect(workloadMeshState([captured, captured], ambientNs)?.note).toBeUndefined();
    // The pod's reason speaks of "this pod", so the workload says how many.
    expect(workloadMeshState([captured, captured], ambientNs)?.reason).toMatch(/^all 2 pods: /);
    expect(workloadMeshState([captured], ambientNs)?.reason).not.toMatch(/^all/);
    // The tooltip names the pod that made the badge a warning.
    const three = workloadMeshState([captured, unmarked, held], ambientNs);
    expect(three).toMatchObject({ share: '1/3', note: 'ambient-pending' });
    expect(three?.reason).toMatch(/^2 of 3 pods differ, for example: .*=pending/);
    const waiting = asObj({
      metadata: { name: 'd', namespace: 'apps' },
      spec: { containers: [{ name: 'app' }] },
      status: { phase: 'Pending' },
    });
    const notCaptured = workloadMeshState([unmarked, waiting], ambientNs);
    expect(notCaptured).toMatchObject({ mode: 'out-of-mesh', note: 'not-captured' });
    expect(notCaptured?.reason).toMatch(
      /^1 of 2 pods is meant for ambient .*has not marked this pod.*; 1 of 2 pods differs: .*has not started yet/
    );
    // One pending pod beside one opted out: counted by what each is.
    const optedOut = asObj({
      metadata: { name: 'e', namespace: 'apps', labels: { 'istio.io/dataplane-mode': 'none' } },
      spec: { containers: [{ name: 'app' }] },
    });
    const beside = workloadMeshState([optedOut, held], ambientNs)!;
    expect(beside.reason).toMatch(/^1 of 2 pods is meant for ambient but not \(fully\) captured/);
    // Not every pod is pending, though every pod not captured is.
    expect(meshBadgeText(beside, 'Out of mesh')).toEqual({ label: 'Out of mesh', tone: 'warning' });
    // With a share the pod that warns sets the tone, not the one named as differing.
    const starting = asObj({ ...marked('d').jsonData, status: { phase: 'Pending' } });
    const split = workloadMeshState([held, starting], ambientNs)!;
    expect(split.share).toBe('1/2');
    expect(meshBadgeText(split, 'Out of mesh').tone).toBe('warning');
  });
});

describe('meshBadgeText per note', () => {
  it('gives every note its label and tone, and a share keeps the mode label', () => {
    const cases: Array<[MeshNote, string, string]> = [
      ['ambient-pending', 'Ambient pending', 'warning'],
      ['not-captured', 'Out of mesh', 'warning'],
      ['no-ztunnel', 'Ambient, no ztunnel', 'warning'],
      ['not-started', 'Not started', 'plain'],
      ['finished', 'Finished', 'plain'],
    ];
    for (const [note, label, tone] of cases) {
      expect(meshBadgeText({ mode: 'out-of-mesh', reason: '', note }, 'Out of mesh')).toEqual({
        label,
        tone,
      });
      expect(
        meshBadgeText({ mode: 'out-of-mesh', reason: '', note, share: '1/2' }, 'Out of mesh')
      ).toEqual({ label: 'Out of mesh 1/2', tone });
    }
  });
});

describe('waypoint coverage across clusters', () => {
  // `istioctl waypoint apply` names every waypoint `waypoint`, so two selected
  // clusters often both have default/waypoint.
  const obj = (cluster: string, metadata: any, extra: any = {}) =>
    ({ cluster, metadata, jsonData: { metadata }, ...extra } as any);
  const useWaypoint = { 'istio.io/use-waypoint': 'waypoint' };
  const namespaces = [
    obj('a', { name: 'default' }),
    obj('b', { name: 'default', labels: useWaypoint }),
    obj('a', { name: 'shop' }),
    obj('b', { name: 'shop', labels: useWaypoint }),
  ];

  it('counts a namespace only for the waypoint in its own cluster', () => {
    const coverage = waypointCoverage(namespaces, []);
    expect(coverage.get(waypointKey('b', 'default', 'waypoint'))?.namespaces).toEqual(['default']);
    expect(coverage.get(waypointKey('a', 'default', 'waypoint'))).toBeUndefined();
  });

  it("counts a Service's own label only for the waypoint in its own cluster", () => {
    const services = [
      obj('a', { name: 'cart', namespace: 'shop' }),
      obj('b', { name: 'cart', namespace: 'shop', labels: useWaypoint }),
    ];
    const coverage = waypointCoverage(namespaces, services);
    expect(coverage.get(waypointKey('b', 'shop', 'waypoint'))?.services).toEqual([
      { name: 'cart', namespace: 'shop', source: 'object' },
    ]);
    expect(coverage.get(waypointKey('a', 'shop', 'waypoint'))).toBeUndefined();
  });
});
