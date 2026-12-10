import { K8s } from '@kinvolk/headlamp-plugin/lib';
import { KubeObject } from '@kinvolk/headlamp-plugin/lib/k8s/cluster';
import { Typography } from '@mui/material';
import { MeshBadge } from '../components/common/Badges';
import { useZtunnelPresence } from '../lib/detect';
import { useSidecarInjectors } from '../lib/injection';
import {
  ambientCaptureOf,
  InjectorStateLike,
  namespaceOf,
  podMeshState,
  unsureOwnerState,
  workloadMeshState,
  workloadPods,
} from '../lib/mesh';
import { readFor, requestOf } from '../lib/readScope';
import { useCoveredList, useReadScope } from '../lib/useReadScope';

/**
 * Adds a "Mesh" column to Headlamp's own Pod and workload lists.
 *
 * Only tables that declare an ID can be targeted, which today means
 * `headlamp-pods` and `headlamp-workloads`. Namespace and Service lists do not
 * set one, so those views get the information through their details sections
 * instead.
 */

function PodMeshCell({ pod }: { pod: KubeObject }) {
  // react-query dedupes this across every cell in the table.
  const [namespaces] = useCoveredList(K8s.ResourceClasses.Namespace).query;
  const ns = namespaceOf(pod, namespaces);
  const injectors = useSidecarInjectors(pod.cluster);
  // Only a pod istio-cni marked enrolled needs to know whether ztunnel runs:
  // the mark and the redirection stay when ztunnel is removed.
  if (ambientCaptureOf(pod) === 'enabled') {
    return <EnrolledPodMeshBadge pod={pod} namespace={ns} injectors={injectors} />;
  }
  return <MeshBadge state={podMeshState(pod, ns as any, injectors)} />;
}

function EnrolledPodMeshBadge({
  pod,
  namespace,
  injectors,
}: {
  pod: KubeObject;
  namespace: unknown;
  injectors: InjectorStateLike;
}) {
  const ztunnel = useZtunnelPresence(pod.cluster);
  return <MeshBadge state={podMeshState(pod, namespace as any, injectors, ztunnel)} />;
}

function WorkloadMeshCell({ workload }: { workload: KubeObject }) {
  const [namespaces] = useCoveredList(K8s.ResourceClasses.Namespace).query;
  const ns = namespaceOf(workload, namespaces);

  // Headlamp's workload page lists every pod for its charts, so this reads
  // the same cached list instead of asking again for each row.
  const { query: podQuery } = useCoveredList(K8s.ResourceClasses.Pod);
  const [pods] = podQuery;
  // The same list the workload page shows, so no request of its own.
  const { query: replicaSetQuery } = useCoveredList(K8s.ResourceClasses.ReplicaSet);
  const [replicaSets] = replicaSetQuery;
  const { clusters, limitFor } = useReadScope();
  const injectors = useSidecarInjectors(workload.cluster);

  const dash = (
    <Typography variant="body2" color="text.disabled">
      —
    </Typography>
  );
  // A CronJob has no selector and never runs pods of its own.
  if (!(workload.jsonData as any)?.spec?.selector) return dash;

  const scope = { cluster: workload.cluster, namespace: workload.metadata.namespace ?? '' };
  // Only a Deployment's pods are tied through a ReplicaSet.
  const replicaSetRead =
    (workload.jsonData as any)?.kind === 'Deployment'
      ? readFor(
          replicaSetQuery,
          requestOf(K8s.ResourceClasses.ReplicaSet, []),
          scope,
          clusters,
          limitFor
        )
      : 'complete';
  const { pods: own, unsure } = pods
    ? workloadPods(workload, pods, {
        items: replicaSets,
        complete: replicaSetRead === 'complete',
      })
    : { pods: [], unsure: 0 };
  if (unsure > 0) {
    return <MeshBadge state={unsureOwnerState(unsure, replicaSetRead === 'loading')} />;
  }
  if (own.some(pod => ambientCaptureOf(pod) === 'enabled')) {
    return (
      <EnrolledWorkloadMeshBadge
        cluster={workload.cluster}
        pods={own}
        namespace={ns}
        injectors={injectors}
      />
    );
  }
  const state = pods && workloadMeshState(own, ns as any, injectors);
  if (state) return <MeshBadge state={state} />;
  // A failed list can still hold the pods of the namespaces that answered, so
  // finding none here does not mean the workload has none. Only this
  // workload's own cluster and namespace decide, listed one at a time.
  const read = readFor(podQuery, requestOf(K8s.ResourceClasses.Pod, []), scope, clusters, limitFor);
  if (read === 'unreadable' || read === 'partial') {
    return <MeshBadge state={{ mode: 'unknown', reason: 'pods not readable' }} />;
  }
  // "—" means no pods; until the list arrives we do not know that yet. Listed
  // a namespace at a time, it holds some namespaces' pods before the rest.
  if (!pods || read === 'loading') {
    return <MeshBadge state={{ mode: 'unknown', reason: 'pods still loading' }} />;
  }
  return dash;
}

function EnrolledWorkloadMeshBadge({
  cluster,
  pods,
  namespace,
  injectors,
}: {
  cluster?: string;
  pods: KubeObject[];
  namespace: unknown;
  injectors: InjectorStateLike;
}) {
  const ztunnel = useZtunnelPresence(cluster);
  const state = workloadMeshState(pods, namespace as any, injectors, ztunnel);
  return state ? <MeshBadge state={state} /> : null;
}

/**
 * Headlamp v0.45 and v0.46 redraw a cell only when its column value changes
 * (MemoCell in components/common/Table/Table.tsx; main also compares the
 * row). The value is the row's object itself, which Headlamp replaces on
 * every watch update (KubeList.applyUpdate), so the badge follows the pod.
 * Not being text, it stays out of the search box (TanStack searches only
 * string and number columns), and sorting and filtering on it are off.
 */
const meshColumn = (render: (item: any) => JSX.Element) => ({
  id: 'istio-mesh',
  label: 'Mesh',
  getValue: (item: any) => item,
  sort: false,
  disableFiltering: true,
  render,
  gridTemplate: 'min-content',
});

export const meshColumnsProcessor = {
  id: 'istio-headlamp-plugin-mesh-column',
  processor: ({ id, columns }: { id: string; columns: any[] }) => {
    if (columns.some((c: any) => c?.id === 'istio-mesh')) return columns;

    if (id === 'headlamp-pods') {
      return insertBeforeAge(
        columns,
        meshColumn(item => <PodMeshCell pod={item} />)
      );
    }
    if (id === 'headlamp-workloads') {
      return insertBeforeAge(
        columns,
        meshColumn(item => <WorkloadMeshCell workload={item} />)
      );
    }
    return columns;
  },
};

/** Keep "Age" last, where people expect it. */
function insertBeforeAge(columns: any[], column: any): any[] {
  const ageIndex = columns.findIndex((c: any) => c === 'age' || c?.id === 'age');
  if (ageIndex < 0) return [...columns, column];
  return [...columns.slice(0, ageIndex), column, ...columns.slice(ageIndex)];
}
