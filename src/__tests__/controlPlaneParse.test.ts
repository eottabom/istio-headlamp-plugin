import { describe, expect, it } from 'vitest';
import {
  ControlPlaneInputs,
  controlPlaneNamespace,
  controlPlaneNamespaceKnown,
  controlPlaneNamespaces,
  controlPlaneStatus,
  crdState,
  DataPlaneGap,
  DataPlaneInputs,
  dataPlaneNamespaces,
  dataPlaneResourceUnknown,
  dataPlaneStatus,
  dataPlaneUnknownDetail,
  dataPlaneUnknownReasons,
  dataPlaneUnknownReasonText,
  forbiddenDataPlaneNamespaces,
  hasRunningIstiod,
  isIstiod,
  isRunningIstiod,
  istiodDeploymentSummary,
  istiodNamespaces,
  istiodUnavailable,
  istiodVersion,
  istiodVersions,
  istiodWhere,
  managedControlPlanes,
  managedLookup,
  managedStatusNote,
  otherMeshConfigReaders,
  preferRunningIstiods,
  runningIstiodNamespaces,
  runningMeshConfigNames,
  sharesMeshConfig,
  stoppedMeshConfigNames,
  trustedZtunnelNamespaces,
  withIstioSystem,
} from '../lib/controlPlaneParse';
import { istiodDeployment } from './injectorFixtures';

// No replica count: read as 1, the count the API server would have set.
const istiod = (namespace: string, name = 'istiod') => ({
  metadata: { name, namespace },
  spec: {} as { replicas?: number },
});
const scaledTo = (replicas: number, d: ReturnType<typeof istiod>) => ({ ...d, spec: { replicas } });

describe('controlPlaneNamespace', () => {
  it('uses the namespace istiod runs in', () => {
    expect(controlPlaneNamespace([istiod('aks-istio-system', 'istiod-asm-1-30')])).toBe(
      'aks-istio-system'
    );
  });

  it('prefers istio-system when istiod runs in several namespaces', () => {
    expect(controlPlaneNamespace([istiod('a-mesh'), istiod('istio-system')])).toBe('istio-system');
  });

  it('picks the same namespace whatever order the API lists them in', () => {
    expect(controlPlaneNamespace([istiod('mesh-b'), istiod('mesh-a')])).toBe('mesh-a');
    expect(controlPlaneNamespace([istiod('mesh-a'), istiod('mesh-b')])).toBe('mesh-a');
  });

  it('falls back to istio-system when no istiod is found', () => {
    expect(controlPlaneNamespace([])).toBe('istio-system');
  });

  // An istiod left in istio-system after moving the control plane (#62).
  it('passes over an istiod scaled to zero in istio-system', () => {
    expect(controlPlaneNamespace([scaledTo(0, istiod('istio-system')), istiod('mesh-live')])).toBe(
      'mesh-live'
    );
    expect(
      controlPlaneNamespace([scaledTo(0, istiod('istio-system')), scaledTo(2, istiod('mesh-live'))])
    ).toBe('mesh-live');
  });

  it('passes over a scaled-down istiod that would sort first', () => {
    expect(controlPlaneNamespace([scaledTo(0, istiod('mesh-a')), istiod('mesh-b')])).toBe('mesh-b');
  });

  it('still prefers istio-system among running istiods', () => {
    expect(
      controlPlaneNamespace([
        scaledTo(0, istiod('a-mesh')),
        istiod('b-mesh'),
        istiod('istio-system'),
      ])
    ).toBe('istio-system');
  });

  it('counts a revision scaled to zero next to a running one by the running one', () => {
    expect(
      controlPlaneNamespace([
        scaledTo(0, istiod('istio-system', 'istiod-1-29')),
        istiod('istio-system', 'istiod-1-30'),
        istiod('mesh-a'),
      ])
    ).toBe('istio-system');
  });

  it('keeps the old choice when every istiod is scaled to zero', () => {
    expect(
      controlPlaneNamespace([scaledTo(0, istiod('mesh-a')), scaledTo(0, istiod('istio-system'))])
    ).toBe('istio-system');
    expect(
      controlPlaneNamespace([scaledTo(0, istiod('mesh-b')), scaledTo(0, istiod('mesh-a'))])
    ).toBe('mesh-a');
  });
});

describe('isRunningIstiod', () => {
  it('reads spec.replicas above zero as running', () => {
    expect(isRunningIstiod(scaledTo(1, istiod('istio-system')))).toBe(true);
    expect(isRunningIstiod(scaledTo(3, istiod('istio-system')))).toBe(true);
  });

  it('reads zero replicas as not running', () => {
    expect(isRunningIstiod(scaledTo(0, istiod('istio-system')))).toBe(false);
  });

  // The API server defaults replicas to 1; only hand-made objects lack it.
  it('counts a Deployment without a replica count as running', () => {
    expect(isRunningIstiod({})).toBe(true);
    expect(isRunningIstiod({ spec: {} })).toBe(true);
    expect(isRunningIstiod({ spec: { replicas: null } })).toBe(true);
    expect(isRunningIstiod({ spec: null })).toBe(true);
  });
});

describe('isRunningIstiod while scaling down', () => {
  // Its old Pods can still serve proxies until they are gone.
  it('counts one scaled to zero while Pods are left', () => {
    expect(isRunningIstiod({ spec: { replicas: 0 }, status: { replicas: 1 } })).toBe(true);
    expect(isRunningIstiod({ spec: { replicas: 0 }, status: { replicas: 0 } })).toBe(false);
    expect(isRunningIstiod({ spec: { replicas: 0 }, status: {} })).toBe(false);
    expect(isRunningIstiod({ spec: { replicas: 0 }, status: null })).toBe(false);
  });
});

describe('isRunningIstiod on raw JSON', () => {
  // useMeshStatus hands pages Headlamp objects, whose JSON sits in jsonData.
  it('reads the replica count from jsonData.spec', () => {
    expect(isRunningIstiod({ jsonData: { spec: { replicas: 0 } } })).toBe(false);
    expect(isRunningIstiod({ jsonData: { spec: { replicas: 2 } } })).toBe(true);
    expect(isRunningIstiod({ jsonData: {} })).toBe(true);
  });

  it('reads the Pods left from jsonData.status', () => {
    expect(isRunningIstiod({ jsonData: { spec: { replicas: 0 }, status: { replicas: 2 } } })).toBe(
      true
    );
  });
});

describe('preferRunningIstiods', () => {
  it('keeps only the running istiods', () => {
    const stale = scaledTo(0, istiod('istio-system', 'istiod-1-29'));
    const live = istiod('istio-system', 'istiod-1-30');
    expect(preferRunningIstiods([stale, live])).toEqual([live]);
  });

  it('keeps every istiod when all are scaled to zero', () => {
    const all = [scaledTo(0, istiod('mesh-a')), scaledTo(0, istiod('mesh-b'))];
    expect(preferRunningIstiods(all)).toEqual(all);
    expect(preferRunningIstiods([])).toEqual([]);
  });
});

describe('controlPlaneNamespaces', () => {
  it('lists every namespace a running istiod is in, once and sorted', () => {
    expect(
      controlPlaneNamespaces([
        istiod('mesh-b'),
        istiod('mesh-a', 'istiod-1-29'),
        istiod('mesh-a', 'istiod-1-30'),
        scaledTo(0, istiod('istio-system')),
      ])
    ).toEqual(['mesh-a', 'mesh-b']);
  });

  it('lists the scaled-down ones when nothing runs', () => {
    expect(controlPlaneNamespaces([scaledTo(0, istiod('mesh-a'))])).toEqual(['mesh-a']);
    expect(controlPlaneNamespaces([])).toEqual([]);
  });
});

describe('istiodNamespaces', () => {
  // ztunnel can stay next to the istiod left behind when the control plane moves.
  it('lists every namespace an istiod is in, scaled to zero or not, once and sorted', () => {
    expect(
      istiodNamespaces([
        istiod('mesh-b'),
        scaledTo(0, istiod('mesh-a')),
        istiod('mesh-b', 'istiod-canary'),
      ])
    ).toEqual(['mesh-a', 'mesh-b']);
    expect(istiodNamespaces([])).toEqual([]);
  });
});

describe('istiodDeploymentSummary', () => {
  it('counts the deployments', () => {
    expect(istiodDeploymentSummary([istiod('istio-system')])).toEqual({
      text: '1 istiod deployment',
      stopped: false,
    });
    expect(istiodDeploymentSummary([])).toEqual({ text: '0 istiod deployments', stopped: false });
  });

  it('names the ones scaled to zero next to running ones', () => {
    expect(
      istiodDeploymentSummary([
        scaledTo(0, istiod('istio-system', 'istiod-1-29')),
        istiod('istio-system', 'istiod-1-30'),
      ])
    ).toEqual({ text: '2 istiod deployments, 1 scaled to zero', stopped: false });
  });

  // Running, but no Pod ready, so it serves no proxy either.
  describe('with an istiod that has no Pod available', () => {
    const down = istiodDeployment('1-30', 1, { available: false });
    const up = istiodDeployment('1-29', 1, { available: true });

    it('counts it as not available and warns when none is left', () => {
      expect(istiodDeploymentSummary([down])).toEqual({
        text: '1 istiod deployment, not available',
        stopped: true,
      });
      expect(istiodDeploymentSummary([down, { ...down }])).toEqual({
        text: '2 istiod deployments, none available',
        stopped: true,
      });
      expect(istiodDeploymentSummary([down, up])).toEqual({
        text: '2 istiod deployments, 1 not available',
        stopped: false,
      });
    });

    it('names it next to one scaled to zero', () => {
      expect(istiodDeploymentSummary([istiodDeployment('1-28', 0), down])).toEqual({
        text: '2 istiod deployments, 1 scaled to zero, 1 not available',
        stopped: true,
      });
      expect(istiodDeploymentSummary([istiodDeployment('1-28', 0), down, up])).toEqual({
        text: '3 istiod deployments, 1 scaled to zero, 1 not available',
        stopped: false,
      });
    });

    // Available=False with Pods available: one failing replica of several.
    it('does not count one that still has a Pod available', () => {
      const degraded = istiodDeployment('1-30', 3, { available: false });
      (degraded.jsonData.status as any).readyReplicas = 2;
      expect(istiodUnavailable(degraded)).toBeUndefined();
      expect(istiodDeploymentSummary([degraded])).toEqual({
        text: '1 istiod deployment',
        stopped: false,
      });
    });

    // Scaled to zero before the controller rewrites the condition: counted
    // once, as scaled to zero, or as running while its Pods are left.
    it('counts one scaled to zero once, whatever its condition says', () => {
      expect(istiodDeploymentSummary([istiodDeployment('1-29', 0, { available: false })])).toEqual({
        text: '1 istiod deployment, scaled to zero',
        stopped: true,
      });
      expect(
        istiodDeploymentSummary([istiodDeployment('1-29', 0, { available: false, podsLeft: 1 })])
      ).toEqual({ text: '1 istiod deployment', stopped: false });
    });

    // Headlamp objects carry `status` as a getter, raw ones as jsonData.
    it('reads the status from either place', () => {
      expect(
        istiodUnavailable({ spec: down.jsonData.spec, status: down.jsonData.status } as any)
      ).toEqual({
        reason: 'MinimumReplicasUnavailable',
      });
      expect(istiodUnavailable(istiodDeployment('1-30', 1))).toBeUndefined();
    });
  });

  it('calls a control plane with every istiod scaled to zero stopped', () => {
    expect(istiodDeploymentSummary([scaledTo(0, istiod('istio-system'))])).toEqual({
      text: '1 istiod deployment, scaled to zero',
      stopped: true,
    });
    expect(istiodDeploymentSummary([scaledTo(0, istiod('a')), scaledTo(0, istiod('b'))])).toEqual({
      text: '2 istiod deployments, all scaled to zero',
      stopped: true,
    });
  });
});

describe('sharesMeshConfig', () => {
  const withEnv = (replicas: number, container: Record<string, unknown>) => ({
    metadata: { name: 'istiod', namespace: 'istio-system' },
    spec: { replicas, template: { spec: { containers: [container] } } },
  });
  const shared = (value: Record<string, unknown>) => ({
    env: [{ name: 'SHARED_MESH_CONFIG', ...value }],
  });

  it('is set where a running istiod merges in another mesh config, or may', () => {
    expect(sharesMeshConfig([withEnv(1, shared({ value: 'mesh-shared' }))], 'istio-system')).toBe(
      true
    );
    expect(
      sharesMeshConfig([withEnv(1, shared({ valueFrom: { configMapKeyRef: {} } }))], 'istio-system')
    ).toBe(true);
    expect(sharesMeshConfig([withEnv(1, { envFrom: [{}] })], 'istio-system')).toBe(true);
  });

  it('is not set without one, or for a stopped istiod', () => {
    expect(sharesMeshConfig([withEnv(1, { env: [] })], 'istio-system')).toBe(false);
    expect(sharesMeshConfig([withEnv(0, shared({ value: 'mesh-shared' }))], 'istio-system')).toBe(
      false
    );
  });
});

describe('otherMeshConfigReaders', () => {
  const deploy = (namespace: string, revision: string | undefined, replicas: number) => ({
    metadata: {
      name: 'istiod',
      namespace,
      labels: revision ? { 'istio.io/rev': revision } : {},
    },
    spec: { replicas },
  });

  it('lists the other namespaces a running istiod runs in, with their mesh configs', () => {
    expect(
      otherMeshConfigReaders(
        [
          deploy('istio-system', undefined, 1),
          deploy('istio-ops', '1-30', 1),
          deploy('istio-ops', '1-29', 0),
          deploy('istio-old', undefined, 0),
        ],
        'istio-system'
      )
    ).toEqual([
      { namespace: 'istio-ops', stopped: ['istio-1-29'], running: ['istio-1-30'], shared: false },
    ]);
  });

  it('is empty with one control-plane namespace', () => {
    expect(otherMeshConfigReaders([deploy('istio-system', undefined, 1)], 'istio-system')).toEqual(
      []
    );
  });

  // An istiod's Deployment with the given containers.
  const withContainers = (namespace: string, containers: unknown[]) => ({
    ...deploy(namespace, undefined, 1),
    spec: { replicas: 1, template: { spec: { containers } } },
  });
  const discovery = (clusterId?: string) => ({
    name: 'discovery',
    env: clusterId ? [{ name: 'CLUSTER_ID', value: clusterId }] : [],
  });

  // CLUSTER_ID does not say which cluster's proxies an istiod serves, so
  // leaving one out could confirm a root its proxies do not take.
  it('keeps every istiod, whatever CLUSTER_ID it carries', () => {
    const cases: [unknown[], string][] = [
      // An external control plane beside this cluster's own istiod.
      [
        [
          withContainers('istio-system', [discovery()]),
          withContainers('external-istiod', [discovery('remote1')]),
        ],
        'external-istiod',
      ],
      // Picked first by name, the external one is the control-plane namespace.
      [
        [
          withContainers('external-istiod', [discovery('remote1')]),
          withContainers('mesh-local', [discovery()]),
        ],
        'mesh-local',
      ],
      // Another container of the Deployment sets CLUSTER_ID.
      [
        [
          withContainers('istio-system', [discovery()]),
          withContainers('istio-ops', [
            discovery(),
            { name: 'logger', env: [{ name: 'CLUSTER_ID', value: 'logs' }] },
          ]),
        ],
        'istio-ops',
      ],
      // Two control planes in this cluster, only their clusterName differs.
      [
        [
          withContainers('istio-system', [discovery('cluster1')]),
          withContainers('istio-ops', [discovery()]),
        ],
        'istio-ops',
      ],
    ];
    for (const [istiods, other] of cases) {
      const found = istiods as Parameters<typeof otherMeshConfigReaders>[0];
      expect(
        otherMeshConfigReaders(found, controlPlaneNamespace(found)).map(o => o.namespace)
      ).toEqual([other]);
    }
  });
});

describe('stoppedMeshConfigNames', () => {
  const rev = (
    name: string,
    revision: string | undefined,
    replicas: number,
    namespace = 'istio-system'
  ) => ({
    metadata: { name, namespace, labels: revision ? { 'istio.io/rev': revision } : {} },
    spec: { replicas },
  });

  // An upgrade that scaled the old revision down instead of removing it.
  it('names the mesh config of a revision scaled to zero next to a running one', () => {
    expect(
      stoppedMeshConfigNames(
        [rev('istiod-1-29', '1-29', 0), rev('istiod-1-30', '1-30', 1)],
        'istio-system'
      )
    ).toEqual(['istio-1-29']);
  });

  it('keeps a revision with any running istiod', () => {
    expect(
      stoppedMeshConfigNames(
        [rev('istiod-1-30', '1-30', 0), rev('istiod-1-30-b', '1-30', 1)],
        'istio-system'
      )
    ).toEqual([]);
  });

  // The usual canary upgrade: the unrevisioned install scaled down after
  // moving to a revision; its `istio` ConfigMap would otherwise be picked first.
  it('names the istio ConfigMap of a default revision scaled to zero', () => {
    expect(
      stoppedMeshConfigNames(
        [rev('istiod', 'default', 0), rev('istiod-1-30', '1-30', 1)],
        'istio-system'
      )
    ).toEqual(['istio']);
    expect(
      stoppedMeshConfigNames(
        [rev('istiod', undefined, 0), rev('istiod-1-30', '1-30', 1)],
        'istio-system'
      )
    ).toEqual(['istio']);
  });

  it('keeps a ConfigMap a running istiod merges in as SHARED_MESH_CONFIG', () => {
    const shared = {
      ...rev('istiod-1-30', '1-30', 1),
      spec: {
        replicas: 1,
        template: {
          spec: { containers: [{ env: [{ name: 'SHARED_MESH_CONFIG', value: 'istio' }] }] },
        },
      },
    };
    expect(stoppedMeshConfigNames([rev('istiod', 'default', 0), shared], 'istio-system')).toEqual(
      []
    );
  });

  // The value cannot be read from the Deployment, so it may name any of them.
  it('names nothing when a running istiod takes SHARED_MESH_CONFIG from elsewhere', () => {
    const withContainer = (container: any) => ({
      ...rev('istiod-1-30', '1-30', 1),
      spec: { replicas: 1, template: { spec: { containers: [container] } } },
    });
    const valueFrom = withContainer({
      env: [
        {
          name: 'SHARED_MESH_CONFIG',
          valueFrom: { configMapKeyRef: { name: 'settings', key: 'shared' } },
        },
      ],
    });
    const envFrom = withContainer({ envFrom: [{ configMapRef: { name: 'settings' } }] });
    expect(
      stoppedMeshConfigNames([rev('istiod', 'default', 0), valueFrom], 'istio-system')
    ).toEqual([]);
    expect(stoppedMeshConfigNames([rev('istiod', 'default', 0), envFrom], 'istio-system')).toEqual(
      []
    );
  });

  it('names nothing when no istiod runs there', () => {
    expect(stoppedMeshConfigNames([rev('istiod-1-29', '1-29', 0)], 'istio-system')).toEqual([]);
    expect(stoppedMeshConfigNames([], 'istio-system')).toEqual([]);
  });

  it('looks only at the namespace the mesh config is read from', () => {
    expect(
      stoppedMeshConfigNames(
        [rev('istiod-1-29', '1-29', 0, 'mesh-old'), rev('istiod-1-30', '1-30', 1)],
        'istio-system'
      )
    ).toEqual([]);
  });
});

describe('runningMeshConfigNames', () => {
  const rev = (
    name: string,
    revision: string | undefined,
    replicas: number,
    namespace = 'istio-system'
  ) => ({
    metadata: { name, namespace, labels: revision ? { 'istio.io/rev': revision } : {} },
    spec: { replicas },
  });

  it('names the mesh configs the running istiods in the namespace read', () => {
    expect(
      runningMeshConfigNames(
        [
          rev('istiod', undefined, 1),
          rev('istiod-1-29', '1-29', 0),
          rev('istiod-1-30', '1-30', 2),
          rev('istiod-1-31', '1-31', 1, 'mesh-b'),
        ],
        'istio-system'
      )
    ).toEqual(['istio', 'istio-1-30']);
    expect(runningMeshConfigNames([], 'istio-system')).toEqual([]);
  });
});

describe('hasRunningIstiod', () => {
  it('finds a running istiod among the Deployments', () => {
    expect(hasRunningIstiod([istiod('istio-system')])).toBe(true);
    expect(
      hasRunningIstiod([
        scaledTo(0, istiod('istio-system', 'istiod-1-29')),
        scaledTo(1, istiod('istio-system', 'istiod-1-30')),
      ])
    ).toBe(true);
  });

  it('does not count an istiod scaled to zero', () => {
    expect(hasRunningIstiod([scaledTo(0, istiod('istio-system'))])).toBe(false);
    expect(hasRunningIstiod([])).toBe(false);
  });

  it('does not count a running Deployment that is not istiod', () => {
    expect(hasRunningIstiod([scaledTo(1, istiod('istio-system', 'prometheus'))])).toBe(false);
  });
});

describe('controlPlaneNamespaceKnown', () => {
  it('knows the namespace a running istiod was found in, even if another scope failed', () => {
    expect(controlPlaneNamespaceKnown(true, 'complete')).toBe(true);
    expect(controlPlaneNamespaceKnown(true, 'partial')).toBe(true);
  });

  it('trusts the istio-system fallback only after a lookup that answered', () => {
    expect(controlPlaneNamespaceKnown(false, 'complete')).toBe(true);
  });

  // A 500 hides an istiod outside istio-system as well as a 403 does.
  it('does not trust the fallback after a failed or pending lookup', () => {
    expect(controlPlaneNamespaceKnown(false, 'unreadable')).toBe(false);
    expect(controlPlaneNamespaceKnown(false, 'partial')).toBe(false);
    expect(controlPlaneNamespaceKnown(false, 'loading')).toBe(false);
  });
});

/**
 * ztunnel and istio-cni are looked for next to istiod. When the cluster-wide
 * istiod lookup fails, only istio-system and kube-system are searched, and an
 * empty answer there says nothing about a custom namespace (#58).
 */
describe('dataPlaneStatus', () => {
  // The cluster-wide Deployment list was refused; the fallback namespaces
  // answered and held no istiod, ztunnel or istio-cni.
  const undiscovered: DataPlaneInputs = {
    discovery: 'unreadable',
    runningIstiodFound: false,
    istiodList: 'complete',
    daemonSetsLoading: false,
    daemonSetErrors: [],
    ztunnelFound: false,
    cniFound: false,
  };
  const discovered: DataPlaneInputs = { ...undiscovered, discovery: 'complete' };

  it('keeps a missing ztunnel unknown when only the fallback namespaces were searched', () => {
    expect(dataPlaneStatus(undiscovered)).toEqual({
      loading: false,
      ztunnelUnknown: true,
      cniUnknown: true,
      namespaceUnconfirmed: true,
      listFailed: false,
      istiodHidden: false,
      hiddenNamespaces: [],
    });
  });

  // Discovery is incomplete when some scope failed, not only when all did.
  it('treats a partial lookup that found no istiod as undiscovered', () => {
    expect(dataPlaneStatus({ ...undiscovered, discovery: 'partial' }).ztunnelUnknown).toBe(true);
  });

  it('keeps a ztunnel found in a fallback namespace', () => {
    const status = dataPlaneStatus({ ...undiscovered, ztunnelFound: true });
    expect(status.ztunnelUnknown).toBe(false);
    // istio-cni may still sit next to istiod, wherever that is.
    expect(status.cniUnknown).toBe(true);
  });

  it('reads a missing ztunnel as absent once the namespace was discovered', () => {
    expect(dataPlaneStatus(discovered)).toEqual({
      loading: false,
      ztunnelUnknown: false,
      cniUnknown: false,
      namespaceUnconfirmed: false,
      listFailed: false,
      istiodHidden: false,
      hiddenNamespaces: [],
    });
  });

  // With allowed namespaces set, a lookup that answered in full may still have
  // skipped istiod's namespace, so useCoveredList reports it partial.
  it('does not trust a lookup limited by cluster settings that found no running istiod', () => {
    const limited: DataPlaneInputs = {
      ...discovered,
      discovery: 'partial',
      istiodHidden: true,
    };
    const status = dataPlaneStatus(limited);
    expect(status).toMatchObject({
      ztunnelUnknown: true,
      cniUnknown: true,
      namespaceUnconfirmed: true,
      istiodHidden: true,
    });
    // A lookup that failed is reported as failed, not as limited by settings.
    expect(dataPlaneStatus({ ...limited, istiodHidden: false })).toMatchObject({
      namespaceUnconfirmed: true,
      istiodHidden: false,
    });
    // A running istiod among the allowed namespaces settles it.
    const found = dataPlaneStatus({ ...limited, runningIstiodFound: true });
    expect(found).toMatchObject({ ztunnelUnknown: false, istiodHidden: false });
  });

  // Headlamp drops a namespace the settings leave out even from a list that
  // names it, and the list answers in full.
  it('keeps a missing ztunnel unknown when settings hide a namespace it may sit in', () => {
    const hidden = dataPlaneStatus({ ...discovered, hiddenNamespaces: ['istio-system'] });
    expect(hidden).toMatchObject({
      ztunnelUnknown: true,
      cniUnknown: true,
      namespaceUnconfirmed: false,
      hiddenNamespaces: ['istio-system'],
    });
    expect(
      dataPlaneStatus({ ...discovered, hiddenNamespaces: ['istio-system'], ztunnelFound: true })
        .ztunnelUnknown
    ).toBe(false);
  });

  // istio-system wins discovery whenever istiod runs there, so finding one in
  // the fallback settles the namespace the failed lookup could not.
  it('settles the namespace by an istiod found in istio-system', () => {
    const status = dataPlaneStatus({ ...undiscovered, runningIstiodFound: true });
    expect(status.namespaceUnconfirmed).toBe(false);
    expect(status.ztunnelUnknown).toBe(false);
  });

  // An istiod left in istio-system at zero replicas loses to a live one
  // elsewhere, which the failed lookup could have missed (#62).
  it('does not settle it by an istiod scaled to zero in istio-system', () => {
    const status = dataPlaneStatus({
      ...undiscovered,
      runningIstiodFound: hasRunningIstiod([scaledTo(0, istiod('istio-system'))]),
    });
    expect(status.namespaceUnconfirmed).toBe(true);
    expect(status.ztunnelUnknown).toBe(true);
  });

  it('does not settle it when istio-system could not be listed either', () => {
    expect(dataPlaneStatus({ ...undiscovered, istiodList: 'unreadable' }).ztunnelUnknown).toBe(
      true
    );
  });

  // A pending lookup leaves istio-system as the namespace for now; calling the
  // empty answer there "unknown" would flash before the real one is read.
  it('waits for the lookup and the fallback istiod list', () => {
    for (const pending of [
      { ...undiscovered, discovery: 'loading' as const },
      { ...undiscovered, istiodList: 'loading' as const },
      { ...discovered, daemonSetsLoading: true },
    ]) {
      expect(dataPlaneStatus(pending)).toMatchObject({
        loading: true,
        ztunnelUnknown: false,
        cniUnknown: false,
      });
    }
  });

  // istiod's Deployment names the namespace ztunnel was installed in.
  it("waits on istiod's Deployment only while a DaemonSet is not found", () => {
    expect(dataPlaneStatus({ ...discovered, istiodList: 'loading' }).loading).toBe(true);
    expect(
      dataPlaneStatus({ ...discovered, istiodList: 'loading', ztunnelFound: true, cniFound: true })
        .loading
    ).toBe(false);
  });

  describe('with the cluster-wide DaemonSet list', () => {
    it('settles a missing DaemonSet once the list is complete, whatever the namespaces said', () => {
      for (const inputs of [
        undiscovered,
        { ...discovered, daemonSetErrors: [{ status: 403 }] },
        { ...discovered, daemonSetsLoading: true },
        { ...discovered, hiddenNamespaces: ['kube-system'] },
      ]) {
        expect(dataPlaneStatus({ ...inputs, clusterWide: 'complete' })).toMatchObject({
          loading: false,
          ztunnelUnknown: false,
          cniUnknown: false,
        });
      }
    });

    it('waits for it while a DaemonSet is not found', () => {
      expect(dataPlaneStatus({ ...discovered, clusterWide: 'loading' }).loading).toBe(true);
      expect(
        dataPlaneStatus({
          ...discovered,
          clusterWide: 'loading',
          ztunnelFound: true,
          cniFound: true,
        }).loading
      ).toBe(false);
    });

    it('falls back to the search next to istiod when it is refused', () => {
      expect(dataPlaneStatus({ ...discovered, clusterWide: 'unreadable' })).toMatchObject({
        loading: false,
        ztunnelUnknown: false,
      });
      expect(dataPlaneStatus({ ...undiscovered, clusterWide: 'partial' })).toMatchObject({
        ztunnelUnknown: true,
      });
    });
  });

  it('keeps DaemonSet failures unknown after a complete discovery', () => {
    expect(dataPlaneStatus({ ...discovered, daemonSetErrors: [{ status: 403 }] })).toMatchObject({
      ztunnelUnknown: true,
      namespaceUnconfirmed: false,
      listFailed: true,
    });
  });

  it('reads a 404 as an answer', () => {
    expect(dataPlaneStatus({ ...discovered, daemonSetErrors: [{ status: 404 }] })).toMatchObject({
      ztunnelUnknown: false,
      listFailed: false,
    });
  });
});

describe('dataPlaneUnknownReasons', () => {
  const gap: DataPlaneGap = {
    dataPlaneNamespaceUnconfirmed: false,
    dataPlaneListFailed: false,
    dataPlaneNamespaces: ['istio-system', 'kube-system'],
    dataPlaneForbiddenNamespaces: [],
  };

  it('names the namespaces searched when istiod could not be found', () => {
    const undiscovered = { ...gap, dataPlaneNamespaceUnconfirmed: true };
    expect(dataPlaneUnknownReasons(undiscovered)).toEqual([
      {
        text: 'the namespace istiod runs in could not be found (the cluster-wide Deployment list failed), so DaemonSets were looked for only in ',
        namespaces: ['istio-system', 'kube-system'],
      },
    ]);
    expect(dataPlaneUnknownReasonText(undiscovered)).toEqual([
      'the namespace istiod runs in could not be found (the cluster-wide Deployment list failed), so DaemonSets were looked for only in istio-system, kube-system',
    ]);
    expect(dataPlaneUnknownDetail(undiscovered)).toBe('istiod namespace not found');
  });

  // Settings that hide a namespace while istiod was found: only that is said.
  it('names hidden namespaces on their own', () => {
    expect(
      dataPlaneUnknownReasonText({ ...gap, dataPlaneHiddenNamespaces: ['kube-system'] })
    ).toEqual(['cluster settings leave out kube-system']);
  });

  it('says when cluster settings kept the lookup from istiod or hide a namespace', () => {
    const scoped = {
      ...gap,
      dataPlaneNamespaceUnconfirmed: true,
      dataPlaneIstiodHidden: true,
      dataPlaneHiddenNamespaces: ['istio-system', 'kube-system'],
    };
    expect(dataPlaneUnknownReasonText(scoped)).toEqual([
      'the namespace istiod runs in is not known, as cluster settings limit the namespaces listed, and no running istiod is among them',
      'cluster settings leave out istio-system, kube-system',
    ]);
    expect(dataPlaneUnknownDetail(scoped)).toBe(
      'istiod namespace not found; hidden by cluster settings: istio-system, kube-system'
    );
  });

  it('names the namespaces that refused the DaemonSet list', () => {
    const denied = {
      ...gap,
      dataPlaneListFailed: true,
      dataPlaneForbiddenNamespaces: ['kube-system'],
    };
    expect(dataPlaneUnknownReasons(denied)).toEqual([
      { text: 'DaemonSet access was denied in ', namespaces: ['kube-system'] },
    ]);
    expect(dataPlaneUnknownReasonText(denied)).toEqual([
      'DaemonSet access was denied in kube-system',
    ]);
    expect(dataPlaneUnknownDetail(denied)).toBe('Access denied in kube-system');
  });

  // A 500 is no refusal; saying "denied" would send someone after RBAC.
  it('does not call a failure without a 403 a denial', () => {
    const failed = { ...gap, dataPlaneListFailed: true };
    expect(dataPlaneUnknownReasonText(failed)).toEqual([
      'DaemonSets could not be listed in one or more namespaces',
    ]);
    expect(dataPlaneUnknownReasons(failed)[0].namespaces).toEqual([]);
    expect(dataPlaneUnknownDetail(failed)).toBe('DaemonSet listing failed');
  });

  it('gives both causes, in the same order as the stat card', () => {
    const both = {
      ...gap,
      dataPlaneNamespaceUnconfirmed: true,
      dataPlaneListFailed: true,
      dataPlaneForbiddenNamespaces: ['kube-system'],
    };
    expect(dataPlaneUnknownReasonText(both)).toEqual([
      'DaemonSet access was denied in kube-system',
      expect.stringContaining('the namespace istiod runs in could not be found'),
    ]);
    expect(dataPlaneUnknownDetail(both)).toBe(
      'Access denied in kube-system; istiod namespace not found'
    );
  });

  it('says nothing when nothing is missing', () => {
    expect(dataPlaneUnknownReasons(gap)).toEqual([]);
    expect(dataPlaneUnknownReasonText(gap)).toEqual([]);
    expect(dataPlaneUnknownDetail(gap)).toBe('');
  });
});

describe('isIstiod', () => {
  it('matches revisioned istiod names', () => {
    expect(isIstiod({ metadata: { name: 'istiod-asm-1-30' } })).toBe(true);
  });

  it('matches the app=istiod label used for discovery, whatever the name', () => {
    expect(isIstiod({ metadata: { name: 'pilot', labels: { app: 'istiod' } } })).toBe(true);
  });

  it('ignores other Deployments', () => {
    expect(isIstiod({ metadata: { name: 'istio-ingressgateway', labels: { app: 'istio' } } })).toBe(
      false
    );
  });
});

describe('dataPlaneNamespaces', () => {
  it('still looks in istio-system when istiod runs elsewhere', () => {
    expect(dataPlaneNamespaces('aks-istio-system')).toEqual([
      'aks-istio-system',
      'istio-system',
      'kube-system',
    ]);
  });

  it('lists istio-system once', () => {
    expect(dataPlaneNamespaces('istio-system')).toEqual(['istio-system', 'kube-system']);
  });

  it('lists kube-system once when istiod runs there', () => {
    expect(dataPlaneNamespaces('kube-system')).toEqual(['kube-system', 'istio-system']);
  });

  // Two control planes in their own namespaces: ztunnel may sit next to either.
  it('also looks next to every other running istiod', () => {
    expect(dataPlaneNamespaces('mesh-a', ['mesh-a', 'mesh-b'])).toEqual([
      'mesh-a',
      'mesh-b',
      'istio-system',
      'kube-system',
    ]);
    expect(dataPlaneNamespaces('istio-system', ['istio-system', 'mesh-b'])).toEqual([
      'istio-system',
      'mesh-b',
      'kube-system',
    ]);
  });

  // ztunnel's chart installed in a namespace of its own, which istiod names.
  it('also looks where istiod trusts ztunnel', () => {
    expect(dataPlaneNamespaces('istio-system', ['istio-system'], ['ztunnel'])).toEqual([
      'istio-system',
      'ztunnel',
      'kube-system',
    ]);
  });
});

describe('trustedZtunnelNamespaces', () => {
  const istiod = (env: { name: string; value?: string }[]) => ({
    jsonData: { spec: { template: { spec: { containers: [{ name: 'discovery', env }] } } } },
  });

  it("reads the namespaces of istiod's CA_TRUSTED_NODE_ACCOUNTS", () => {
    expect(
      trustedZtunnelNamespaces([
        istiod([{ name: 'CA_TRUSTED_NODE_ACCOUNTS', value: 'ztunnel/ztunnel' }]),
        istiod([{ name: 'CA_TRUSTED_NODE_ACCOUNTS', value: 'istio-system/ztunnel, edge/zt' }]),
      ])
    ).toEqual(['edge', 'istio-system', 'ztunnel']);
  });

  it('skips an istiod without it, a value from elsewhere and a malformed account', () => {
    expect(
      trustedZtunnelNamespaces([
        istiod([{ name: 'PILOT_ENABLE_AMBIENT', value: 'true' }]),
        istiod([{ name: 'CA_TRUSTED_NODE_ACCOUNTS' }]),
        istiod([{ name: 'CA_TRUSTED_NODE_ACCOUNTS', value: 'ztunnel,/x' }]),
        {},
      ])
    ).toEqual([]);
  });
});

describe('dataPlaneResourceUnknown', () => {
  const forbidden = { status: 403 };
  const notFound = { status: 404 };

  it('is unknown when a namespace was forbidden and no ztunnel was found', () => {
    expect(dataPlaneResourceUnknown([forbidden], false)).toBe(true);
  });

  it('is settled by a ztunnel that was found, whatever the other namespaces did', () => {
    expect(dataPlaneResourceUnknown([forbidden], true)).toBe(false);
  });

  it('reads an absent ztunnel as absent when every namespace answered', () => {
    expect(dataPlaneResourceUnknown([], false)).toBe(false);
    expect(dataPlaneResourceUnknown(null, false)).toBe(false);
    expect(dataPlaneResourceUnknown(undefined, false)).toBe(false);
  });

  it('reads a 404 as an answer, not as unknown', () => {
    expect(dataPlaneResourceUnknown([notFound], false)).toBe(false);
  });

  // A server error answers nothing about ztunnel, no more than a 403 does.
  it('is unknown when listing failed with a server error or no status', () => {
    expect(dataPlaneResourceUnknown([{ status: 500 }], false)).toBe(true);
    expect(dataPlaneResourceUnknown([{}], false)).toBe(true);
  });

  it('is unknown when one namespace of several was forbidden', () => {
    expect(dataPlaneResourceUnknown([null, forbidden, undefined], false)).toBe(true);
  });

  it('returns only namespaces where DaemonSet listing was forbidden', () => {
    expect(
      forbiddenDataPlaneNamespaces([
        { status: 403, namespace: 'kube-system' },
        { status: 404, namespace: 'istio-system' },
        { status: 403, namespace: 'kube-system' },
        null,
      ])
    ).toEqual(['kube-system']);
  });

  it('does not invent a namespace when an error has none', () => {
    expect(forbiddenDataPlaneNamespaces([{ status: 403 }])).toEqual([]);
  });
});

describe('managedControlPlanes', () => {
  const revision = (name: string, conditions?: any[]) => ({
    metadata: { name },
    status: conditions ? { conditions } : undefined,
  });

  it('reads the channel and the Reconciled condition of a GKE ControlPlaneRevision', () => {
    const managed = managedControlPlanes([
      revision('asm-managed', [
        { type: 'Reconciled', status: 'True' },
        { type: 'Stalled', status: 'False' },
      ]),
    ]);
    expect(managed).toEqual([{ name: 'asm-managed', reconciled: true }]);
  });

  it('reports a revision GKE has not reconciled', () => {
    expect(
      managedControlPlanes([
        revision('asm-managed-rapid', [{ type: 'Reconciled', status: 'False' }]),
      ])
    ).toEqual([{ name: 'asm-managed-rapid', reconciled: false }]);
  });

  it('leaves reconciliation unknown before GKE reports a status', () => {
    expect(managedControlPlanes([revision('asm-managed-stable')])).toEqual([
      { name: 'asm-managed-stable', reconciled: undefined },
    ]);
  });

  it('does not call a Reconciled=Unknown revision not reconciled', () => {
    expect(
      managedControlPlanes([revision('asm-managed', [{ type: 'Reconciled', status: 'Unknown' }])])
    ).toEqual([{ name: 'asm-managed', reconciled: undefined }]);
  });

  it('finds nothing on a cluster without managed revisions', () => {
    expect(managedControlPlanes([])).toEqual([]);
  });
});

describe('managedStatusNote', () => {
  it('says nothing when every revision is reconciled', () => {
    expect(managedStatusNote([{ name: 'asm-managed', reconciled: true }])).toBe('');
  });

  it('reports a pending status instead of calling it not reconciled', () => {
    expect(managedStatusNote([{ name: 'asm-managed' }])).toBe(' (status pending)');
  });

  it('prefers not reconciled when revisions disagree', () => {
    expect(
      managedStatusNote([{ name: 'asm-managed' }, { name: 'asm-managed-rapid', reconciled: false }])
    ).toBe(' (not reconciled)');
  });
});

describe('crdState', () => {
  const name = 'controlplanerevisions.mesh.cloud.google.com';

  it('reads a denied CRD list as unreadable, even with the empty list a failed probe returns', () => {
    expect(crdState([], { status: 403 }, name)).toBe('unreadable');
  });

  it('tells present from absent once the list is in', () => {
    expect(crdState([{ metadata: { name } }], null, name)).toBe('present');
    expect(crdState([{ metadata: { name: 'other' } }], null, name)).toBe('absent');
  });

  it('is loading until the list or an error arrives', () => {
    expect(crdState(null, null, name)).toBe('loading');
  });
});

describe('managedLookup', () => {
  const forbidden = [{ status: 403 }];

  it('ignores a 403 on a cluster whose CRD list has no ControlPlaneRevision', () => {
    // Kubernetes answers 403 for a resource that does not exist when the
    // account is restricted, so the 403 alone says nothing about GKE.
    expect(managedLookup('absent', false, forbidden)).toBe('settled');
  });

  it('does not wait for the revisions when the CRD is known to be absent', () => {
    expect(managedLookup('absent', false, null)).toBe('settled');
  });

  it('reports forbidden when the CRD exists but cannot be listed', () => {
    expect(managedLookup('present', false, forbidden)).toBe('forbidden');
  });

  it('cannot rule a managed control plane out when the CRD list is unreadable too', () => {
    expect(managedLookup('unreadable', false, forbidden)).toBe('forbidden');
  });

  it('treats a 404 as an answer when the CRD list is unreadable', () => {
    expect(managedLookup('unreadable', false, [{ status: 404 }])).toBe('settled');
  });

  it('waits for the CRD list before trusting a 403', () => {
    expect(managedLookup('loading', false, forbidden)).toBe('pending');
  });

  it('waits for the revisions while nothing has answered', () => {
    expect(managedLookup('present', false, [])).toBe('pending');
    expect(managedLookup('present', true, null)).toBe('settled');
  });
});

describe('istiodWhere', () => {
  const found = {
    istiodFound: true,
    managedFound: false,
    runningIstiodFound: true,
    lookup: 'complete' as const,
    limitedBySettings: false,
    istioSystemListed: true,
    istioSystemRead: true,
  };
  const stopped = { ...found, runningIstiodFound: false };

  it('knows the namespace once a running istiod is found with istio-system read', () => {
    expect(istiodWhere(found)).toBe('known');
    expect(istiodWhere({ ...found, lookup: 'partial' })).toBe('known');
  });

  // controlPlaneNamespace prefers istio-system, which was not read.
  it('leaves it open where istio-system was not read', () => {
    expect(istiodWhere({ ...found, istioSystemListed: false })).toBe('istio-system-hidden');
    expect(istiodWhere({ ...found, lookup: 'partial', istioSystemRead: false })).toBe(
      'istio-system-unread'
    );
  });

  // Every namespace read, and no istiod runs: none reads a mesh config.
  it('tells only stopped istiods apart', () => {
    expect(istiodWhere(stopped)).toBe('stopped');
  });

  it('tells the settings apart from a failure', () => {
    expect(istiodWhere({ ...stopped, lookup: 'partial', limitedBySettings: true })).toBe('hidden');
    expect(istiodWhere({ ...stopped, lookup: 'unreadable', istioSystemRead: false })).toBe(
      'not-found'
    );
    // istio-system was read and runs no istiod; the rest could not be read.
    expect(istiodWhere({ ...stopped, lookup: 'unreadable' })).toBe('not-in-istio-system');
  });

  // A remote or external control plane, or none: unless GKE manages it.
  it('finds no istiod in a cluster read in full', () => {
    expect(istiodWhere({ ...stopped, istiodFound: false })).toBe('none');
    expect(istiodWhere({ ...stopped, istiodFound: false, managedFound: true })).toBe('known');
  });
});

describe('controlPlaneStatus', () => {
  const READ: ControlPlaneInputs = {
    istiodFound: true,
    managedFound: false,
    namespaceLoading: false,
    namespaceUnknown: false,
    namespaceKnown: true,
    runningIstiodFound: true,
    namespaceDenied: false,
    deploymentsLoading: false,
    deploymentErrors: [],
    revisions: 'settled',
  };
  const missing = { ...READ, istiodFound: false, runningIstiodFound: false };
  const forbidden = [{ status: 403 }];

  it('reports a found istiod as settled', () => {
    expect(controlPlaneStatus(READ)).toEqual({
      loading: false,
      unknown: false,
      managedUnknown: false,
      denied: false,
    });
  });

  it('does not wait for the revision probe once istiod is found', () => {
    expect(controlPlaneStatus({ ...READ, revisions: 'pending' }).loading).toBe(false);
  });

  // The live istiod may run in a namespace the lookup did not read, whether
  // the settings or a 403 kept it out, so a stopped one says nothing of it.
  it('does not take a stopped istiod as the control plane where istiod was not found', () => {
    const stoppedOnly = { ...READ, runningIstiodFound: false, namespaceKnown: false };
    expect(controlPlaneStatus(stoppedOnly).unknown).toBe(true);
    expect(controlPlaneStatus({ ...stoppedOnly, namespaceKnown: true }).unknown).toBe(false);
    expect(controlPlaneStatus({ ...stoppedOnly, runningIstiodFound: true }).unknown).toBe(false);
    expect(controlPlaneStatus({ ...stoppedOnly, managedFound: true }).unknown).toBe(false);
  });

  // Without this a GKE managed mesh flashed "No istiod" before its
  // ControlPlaneRevision arrived.
  it('waits for the revision probe when no istiod is found', () => {
    expect(controlPlaneStatus({ ...missing, revisions: 'pending' }).loading).toBe(true);
  });

  it('is loading while either Deployment lookup runs', () => {
    expect(controlPlaneStatus({ ...READ, namespaceLoading: true }).loading).toBe(true);
    expect(controlPlaneStatus({ ...READ, deploymentsLoading: true }).loading).toBe(true);
  });

  it('calls a missing control plane not found only when every lookup answered', () => {
    expect(controlPlaneStatus(missing).unknown).toBe(false);
  });

  it('cannot tell when the Deployments were denied', () => {
    const result = controlPlaneStatus({ ...missing, deploymentErrors: forbidden });
    expect(result).toMatchObject({ unknown: true, managedUnknown: false });
  });

  it('cannot tell when the cluster-wide istiod lookup was denied', () => {
    expect(
      controlPlaneStatus({ ...missing, namespaceUnknown: true, namespaceDenied: true })
    ).toMatchObject({ unknown: true, denied: true });
  });

  // A 500 hides an istiod as well as a 403 does; calling it "not found" made
  // the Overview stop before it could show the data plane.
  it('cannot tell when a Deployment lookup failed without a 403', () => {
    expect(controlPlaneStatus({ ...missing, namespaceUnknown: true })).toMatchObject({
      unknown: true,
      denied: false,
    });
    expect(controlPlaneStatus({ ...missing, deploymentErrors: [{ status: 500 }] })).toMatchObject({
      unknown: true,
      denied: false,
      managedUnknown: false,
    });
  });

  it('reads a 404 as an answer', () => {
    expect(controlPlaneStatus({ ...missing, deploymentErrors: [{ status: 404 }] }).unknown).toBe(
      false
    );
  });

  it('names the revision probe when only it was denied', () => {
    const result = controlPlaneStatus({ ...missing, revisions: 'forbidden' });
    expect(result).toMatchObject({ unknown: true, managedUnknown: true });
  });

  it('does not blame the revision probe when the Deployments were denied too', () => {
    const result = controlPlaneStatus({
      ...missing,
      deploymentErrors: forbidden,
      revisions: 'forbidden',
    });
    expect(result.managedUnknown).toBe(false);
  });

  it('accepts a managed control plane even where Deployments were denied', () => {
    const result = controlPlaneStatus({
      ...missing,
      managedFound: true,
      deploymentErrors: forbidden,
    });
    expect(result.unknown).toBe(false);
  });
});

describe('istiodVersion', () => {
  const withImage = (image?: string) => [
    { jsonData: { spec: { template: { spec: { containers: [{ image }] } } } } },
  ];

  it.each([
    ['docker.io/istio/pilot:1.30.1', '1.30.1'],
    ['gcr.io/istio-release/pilot:1.30.1-distroless', '1.30.1-distroless'],
    ['registry.local:5000/istio/pilot:1.30.1', '1.30.1'],
    ['docker.io/istio/pilot:1.30.1@sha256:abc123', '1.30.1'],
  ])('reads the tag of %s', (image, tag) => {
    expect(istiodVersion(withImage(image))).toBe(tag);
  });

  // These used to show part of the digest, or the image path, as the version.
  it.each([
    'docker.io/istio/pilot@sha256:abc123',
    'registry.local:5000/istio/pilot',
    'istio/pilot',
    'istio/pilot:',
  ])('has no version for untagged %s', image => {
    expect(istiodVersion(withImage(image))).toBeUndefined();
  });

  it('has no version without an istiod or an image', () => {
    expect(istiodVersion([])).toBeUndefined();
    expect(istiodVersion(withImage(undefined))).toBeUndefined();
  });

  const revision = (image: string, replicas?: number) => ({
    jsonData: { spec: { replicas, template: { spec: { containers: [{ image }] } } } },
  });

  // A revision left at zero replicas after an upgrade serves no proxy (#62).
  it('reads the version of a running istiod before one scaled to zero', () => {
    expect(
      istiodVersion([revision('istio/pilot:1.29.8', 0), revision('istio/pilot:1.30.9', 1)])
    ).toBe('1.30.9');
  });

  it('still reads one when every istiod is scaled to zero', () => {
    expect(istiodVersion([revision('istio/pilot:1.29.8', 0)])).toBe('1.29.8');
  });

  // The old Pods still serve proxies until they are gone.
  it('keeps the version of a revision still scaling down', () => {
    const scalingDown = {
      jsonData: {
        spec: {
          replicas: 0,
          template: { spec: { containers: [{ image: 'istio/pilot:1.30.1' }] } },
        },
        status: { replicas: 1 },
      },
    };
    expect(istiodVersions([scalingDown, revision('istio/pilot:1.30.9', 1)])).toEqual([
      '1.30.1',
      '1.30.9',
    ]);
  });

  it('lists the versions of the running istiods only', () => {
    expect(
      istiodVersions([
        revision('istio/pilot:1.29.8', 0),
        revision('istio/pilot:1.30.9', 2),
        revision('istio/pilot:1.31.5'),
      ])
    ).toEqual(['1.30.9', '1.31.5']);
    expect(istiodVersions([revision('istio/pilot:1.29.8', 0)])).toEqual(['1.29.8']);
    expect(istiodVersions([])).toEqual([]);
  });
});

describe('runningIstiodNamespaces', () => {
  // Only stopped istiods in both: istiod runs in neither.
  it('leaves out namespaces whose istiods are all scaled to zero', () => {
    expect(
      runningIstiodNamespaces([
        scaledTo(0, istiod('istio-system')),
        scaledTo(0, istiod('istio-canary')),
      ])
    ).toEqual([]);
    expect(
      runningIstiodNamespaces([istiod('istio-system'), scaledTo(0, istiod('istio-old'))])
    ).toEqual(['istio-system']);
  });
});

describe('withIstioSystem', () => {
  // The cluster-wide lookup was refused; istio-system still answered.
  it('adds what istio-system holds that the cluster-wide lookup did not find', () => {
    const inSystem = [istiod('istio-system')];
    expect(withIstioSystem([], inSystem)).toEqual(inSystem);
    expect(withIstioSystem(inSystem, [istiod('istio-system')])).toHaveLength(1);
    // The same name in another cluster is another istiod.
    const inB = { ...istiod('istio-system'), cluster: 'b' };
    expect(withIstioSystem([{ ...istiod('istio-system'), cluster: 'a' }], [inB])).toHaveLength(2);
  });
});

describe('istiodUnavailable', () => {
  it('gives the reason only while Available is False', () => {
    expect(istiodUnavailable(istiodDeployment('1-29', 1, { available: false }))).toEqual({
      reason: 'MinimumReplicasUnavailable',
    });
    expect(istiodUnavailable(istiodDeployment('1-29', 1, { available: true }))).toBeUndefined();
    expect(istiodUnavailable(istiodDeployment('1-29', 1))).toBeUndefined();
  });

  it('counts no available Pod only while it is meant to run', () => {
    const none = istiodDeployment('1-29', 1, { available: true });
    (none.jsonData.status as any).readyReplicas = 0;
    expect(istiodUnavailable(none)).toEqual({});
    const scaled = istiodDeployment('1-29', 0, { available: true, podsLeft: 1 });
    expect(istiodUnavailable(scaled)).toBeUndefined();
  });

  // With minReadySeconds a ready Pod answers before it counts as available.
  it('counts a ready Pod, not an available one', () => {
    const ready = istiodDeployment('1-29', 1, { available: false });
    (ready.jsonData.status as any).readyReplicas = 1;
    expect(istiodUnavailable(ready)).toBeUndefined();
  });

  it('gives the ReplicaFailure reason while Pods cannot be created', () => {
    const quota = istiodDeployment('1-29', 1, { available: false });
    const conditions = quota.jsonData.status.conditions as any[];
    conditions.push({ type: 'ReplicaFailure', status: 'True', reason: 'FailedCreate' });
    expect(istiodUnavailable(quota)).toEqual({ reason: 'FailedCreate' });
    conditions[2].status = 'False';
    expect(istiodUnavailable(quota)).toEqual({ reason: 'MinimumReplicasUnavailable' });
  });

  it('gives no reason when the condition has none', () => {
    const noReason = istiodDeployment('1-29', 1, { available: false });
    delete (noReason.jsonData.status.conditions![1] as { reason?: string }).reason;
    expect(istiodUnavailable(noReason)).toEqual({});
  });
});
