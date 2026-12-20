import { ApiProxy } from '@kinvolk/headlamp-plugin/lib';
import { ReactNode, useEffect, useState } from 'react';
import { hasIstioGroup } from '../lib/detectParse';

/**
 * Renders `children` only where the cluster has Istio, so that on any other
 * cluster Headlamp's pages get no Istio section and start none of its reads.
 *
 * API discovery tells, in one request: it lists the group of every installed
 * CRD, and any signed-in account may read it, where one that may not list
 * CRDs or Istio resources is refused (403) whether or not they exist. Nothing
 * is rendered while it is being read; where it fails, the children are, to
 * report what they cannot read.
 */
export function WhereIstio({ cluster, children }: { cluster?: string; children: ReactNode }) {
  const [answer, setAnswer] = useState<{ cluster?: string; istio: boolean }>();

  useEffect(() => {
    let stale = false;
    const settle = (istio: boolean) => !stale && setAnswer({ cluster, istio });
    // An answer that cannot be parsed says as little as a failed request.
    ApiProxy.clusterRequest('/apis', { cluster })
      .then(discovery => hasIstioGroup(discovery))
      .catch(() => true)
      .then(settle);
    return () => {
      stale = true;
    };
  }, [cluster]);

  return answer && answer.cluster === cluster && answer.istio ? <>{children}</> : null;
}
