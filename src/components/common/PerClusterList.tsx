import {
  CreateResourceButton,
  ResourceListView,
} from '@kinvolk/headlamp-plugin/lib/CommonComponents';
import { ReactNode, useCallback, useEffect, useMemo, useState } from 'react';
import { useSelector } from 'react-redux';
import { ClusterResult, mergeClusterResults, reportedErrors } from '../../lib/clusterList';
import { useCoveredList } from '../../lib/useReadScope';

/**
 * A resource table over several clusters, each listed on its own.
 *
 * Headlamp v0.46 given several clusters checks the kind's apiVersion on the
 * first one only, and lists nothing anywhere when that fails, so one cluster
 * without Istio emptied the table. Headlamp's LIST_VIEW plugin event is not
 * sent from here: it has no way to be raised from rows.
 */
export function PerClusterList({
  clusters,
  title,
  resourceClass,
  columns,
  id,
  children,
}: {
  clusters: string[];
  title: ReactNode;
  resourceClass: any;
  columns: any[];
  id?: string;
  children?: ReactNode;
}) {
  const selected: Set<string> | undefined = useSelector((s: any) => s.filter?.namespaces);
  const namespaces = useMemo(() => [...(selected ?? [])], [selected]);
  const [results, setResults] = useState<Record<string, ClusterResult<any>>>({});
  const report = useCallback(
    (cluster: string, result: ClusterResult<any>) =>
      setResults(previous => ({ ...previous, [cluster]: result })),
    []
  );

  const { items, errors } = useMemo(
    () => mergeClusterResults(clusters, results),
    [clusters, results]
  );
  // Which cluster a row is from, after its namespace, else its name.
  const after = columns.includes('namespace') ? 'namespace' : 'name';
  const withCluster = columns.flatMap(c => (c === after ? [c, 'cluster'] : [c]));

  return (
    <>
      {clusters.map(cluster => (
        <ClusterRead
          key={cluster}
          cluster={cluster}
          namespaces={namespaces}
          resourceClass={resourceClass}
          onResult={report}
        />
      ))}
      <ResourceListView
        title={title}
        id={id}
        columns={withCluster}
        data={items}
        errors={errors as any[]}
        // Given rows rather than a class, Headlamp adds neither of these.
        headerProps={{
          noNamespaceFilter: !resourceClass.isNamespaced,
          titleSideActions: [<CreateResourceButton key="create" resourceClass={resourceClass} />],
        }}
      >
        {children}
      </ResourceListView>
    </>
  );
}

/** Lists the kind in one cluster and hands the result up; renders nothing. */
function ClusterRead({
  cluster,
  namespaces,
  resourceClass,
  onResult,
}: {
  cluster: string;
  namespaces: string[];
  resourceClass: any;
  onResult: (cluster: string, result: ClusterResult<any>) => void;
}) {
  const { query, list } = useCoveredList(resourceClass, { cluster, namespace: namespaces });
  const items: any[] | null = query.items;
  const errors = reportedErrors(query.errors as any[] | null);
  const pending = list.pending || (!items && errors.length === 0 && list.state === 'loading');
  // Both arrays can be new on every render, so the report follows their content.
  const key = JSON.stringify([
    items?.map(item => [item.metadata.uid, item.metadata.resourceVersion]) ?? null,
    errors.map(error => [error.status, error.message]),
    pending,
  ]);

  useEffect(() => {
    onResult(cluster, { items, errors, pending });
    // `key` stands for items, errors and pending.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cluster, key, onResult]);

  return null;
}
