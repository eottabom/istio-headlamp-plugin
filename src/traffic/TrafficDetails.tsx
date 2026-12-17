/**
 * Side panel of the Traffic Map: a node (what it is, In and Out peer by peer, security
 * apart from direction) or an edge (the flows it sums). Everything comes from the
 * flows the map already read; only the pods of a workload are read on top.
 */
import { Icon } from '@iconify/react';
import { Activity, ApiProxy, K8s, Router } from '@kinvolk/headlamp-plugin/lib';
import { Link } from '@kinvolk/headlamp-plugin/lib/CommonComponents';
import {
  Box,
  Button,
  Chip,
  IconButton,
  Link as MuiLink,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  Tooltip,
  Typography,
} from '@mui/material';
import { useTheme } from '@mui/material/styles';
import { Fragment, ReactNode, useEffect, useRef, useState } from 'react';
import { useSelector } from 'react-redux';
import { useHistory } from 'react-router-dom';
import { selectorText } from '../lib/injectionParse';
import { podMode } from '../lib/mesh';
import { podFinished } from '../lib/podPhase';
import { readFailure } from '../lib/prometheusParse';
import {
  EdgeKind,
  FlowRow,
  isApp,
  NodeTraffic,
  PeerRow,
  TrafficEdge,
  TrafficNode,
} from '../lib/trafficGraph';
import {
  formatRate,
  isOutside,
  isRemote,
  OUTSIDE_IN,
  peerLabel,
  remoteCluster,
} from '../lib/trafficParse';
import { useCoveredList } from '../lib/useReadScope';
import { EDGE_TEXT, edgeStyle } from './elements';

/** Kubernetes workloads of the selected namespaces, by `ns/name`. */
export type Workloads = Map<string, any>;

/**
 * A chip in the colour of the map's edges, so it reads the same in light and dark, and
 * dotted like their edges for flows whose mTLS is not reported.
 */
function SecurityChip({ kind }: { kind: EdgeKind }) {
  const theme = useTheme();
  const { color } = edgeStyle(kind, theme);
  return (
    <Chip
      size="small"
      variant="outlined"
      label={EDGE_TEXT[kind]}
      sx={{
        borderColor: color,
        borderStyle: kind === 'unknown' ? 'dotted' : 'solid',
        color: kind === 'no-mtls' ? color : 'text.primary',
      }}
    />
  );
}

/** Workload kinds Istio names flows after, with their Headlamp routes and API paths. */
const WORKLOAD_KINDS = [
  { route: 'Deployment', api: 'apis/apps/v1', plural: 'deployments' },
  { route: 'StatefulSet', api: 'apis/apps/v1', plural: 'statefulsets' },
  { route: 'DaemonSet', api: 'apis/apps/v1', plural: 'daemonsets' },
  { route: 'Job', api: 'apis/batch/v1', plural: 'jobs' },
];

const isFold = (id: string) => id.startsWith('fold:');

/**
 * The maps of the other selected clusters a remote peer leads to, given as props: the
 * panels are kept in Headlamp's store, which freezes them, and a React context in
 * them would then fail.
 */
export interface RemoteMaps {
  /** The cluster whose map a remote peer leads to, if one. */
  mapOf: (peer: string) => string | null;
  /** Shows that cluster's map: unfolds it and scrolls to it. */
  goTo: (cluster: string) => void;
}

/** A button that leads to the map of `cluster`, named `children`. */
function MapLink(props: { maps: RemoteMaps; cluster: string; children: ReactNode }) {
  return (
    <Tooltip title={`Show the map of ${props.cluster}`} describeChild>
      <MuiLink
        component="button"
        onClick={() => props.maps.goTo(props.cluster)}
        sx={{ textAlign: 'left' }}
      >
        {props.children}
      </MuiLink>
    </Tooltip>
  );
}

/** Why a lookup found no page: no such workload, or one read refused or failed. */
const LOOKUP_TEXT = {
  missing: 'No Deployment, StatefulSet, DaemonSet or Job',
  denied: 'Not allowed to read its kind',
  failed: 'Could not check its kind',
};

/**
 * A peer's name, linking to its page. A workload outside the selected namespaces has
 * no known kind: it is looked up on click, one GET per kind, until one is found or a
 * read answers other than "not found".
 */
function PeerLink(props: {
  peer: string;
  cluster: string;
  workloads: Workloads;
  maps?: RemoteMaps | null;
}) {
  const { peer, cluster, workloads, maps } = props;
  const map = maps?.mapOf(peer);
  const history = useHistory();
  // Read when the lookup ends, as the selection may change while it runs.
  const selected = useRef<string[]>([]);
  selected.current = K8s.useSelectedClusters();
  const [state, setState] = useState<'idle' | 'looking' | keyof typeof LOOKUP_TEXT>('idle');
  // The lookup under way; closing the panel or changing the peer drops it, and its state.
  const lookup = useRef(0);
  useEffect(() => {
    setState('idle');
    return () => {
      lookup.current++;
    };
  }, [peer, cluster]);
  // Not in this cluster: a workload here of the same name is another one.
  if (maps && map) {
    return (
      <MapLink maps={maps} cluster={map}>
        {peerLabel(peer)}
      </MapLink>
    );
  }
  if (isOutside(peer) || isRemote(peer)) return <>{peerLabel(peer)}</>;
  if (!peer.includes('/')) {
    return (
      <Link routeName="namespace" params={{ name: peer }} activeCluster={cluster}>
        {peer}
      </Link>
    );
  }
  // An app is a label, with no page of its own.
  if (isApp(peer)) return <>{peer}</>;
  const [namespace, name] = peer.split('/');
  const known = workloads.get(peer);
  if (known) {
    return (
      <Link routeName={known.kind} params={{ namespace, name }} activeCluster={cluster}>
        {peer}
      </Link>
    );
  }
  const open = async () => {
    const id = ++lookup.current;
    setState('looking');
    for (const k of WORKLOAD_KINDS) {
      try {
        await ApiProxy.clusterRequest(`/${k.api}/namespaces/${namespace}/${k.plural}/${name}`, {
          cluster,
        });
        if (id !== lookup.current) return;
        // As activeCluster does on a Link: the map's cluster first, the selection kept.
        const others = selected.current.filter(c => c !== cluster);
        history.push(
          Router.createRouteURL(k.route, {
            namespace,
            name,
            cluster: [cluster, ...others].join('+'),
          })
        );
        return;
      } catch (e) {
        if (id !== lookup.current) return;
        const failure = readFailure(e as { status?: number });
        // Not this kind; try the next one.
        if (failure === 'missing') continue;
        setState(failure);
        return;
      }
    }
    setState('missing');
  };
  const why = state === 'idle' || state === 'looking' ? '' : LOOKUP_TEXT[state];
  return (
    <Tooltip title={why}>
      <MuiLink component="button" onClick={open} sx={{ textAlign: 'left' }}>
        {peer}
        {state === 'looking' ? '…' : ''}
      </MuiLink>
    </Tooltip>
  );
}

function PeerTable(props: {
  title?: string;
  rows: PeerRow[];
  /** The cluster of the map: its links, lookups and pods are there. */
  cluster: string;
  workloads: Workloads;
  maps?: RemoteMaps | null;
  onLocate?: (peer: string) => void;
}) {
  const { title, rows, cluster, workloads, maps, onLocate } = props;
  // Under the width of Peer, Security and Rate on one line, as on a phone, the chip goes
  // under the peer's name, so the name keeps the width of the Security column.
  return (
    <Box mt={title ? 3 : 2} sx={{ containerType: 'inline-size' }}>
      {title && (
        <Typography variant="h5" gutterBottom>
          {title}
        </Typography>
      )}
      {rows.length === 0 ? (
        <Typography sx={{ opacity: 0.8 }}>None</Typography>
      ) : (
        <Table
          size="small"
          sx={{
            '@container (max-width: 419px)': {
              '& .security': { display: 'none' },
              '& .security-below': { display: 'block' },
            },
          }}
        >
          <TableHead>
            <TableRow>
              <TableCell>Peer</TableCell>
              <TableCell className="security">Security</TableCell>
              <TableCell align="right">Rate</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {rows.map(r => (
              <TableRow key={`${r.peer}|${r.kind}`}>
                <TableCell sx={{ overflowWrap: 'anywhere' }}>
                  <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
                    <PeerLink peer={r.peer} cluster={cluster} workloads={workloads} maps={maps} />
                    {onLocate && (
                      <IconButton
                        size="small"
                        title="Show on the map"
                        aria-label={`Show ${peerLabel(r.peer)} on the map`}
                        onClick={() => onLocate(r.peer)}
                      >
                        <Icon icon="mdi:crosshairs-gps" width="16px" />
                      </IconButton>
                    )}
                  </Box>
                  <Box className="security-below" sx={{ display: 'none', mt: 0.5 }}>
                    <SecurityChip kind={r.kind} />
                  </Box>
                </TableCell>
                <TableCell className="security">
                  <SecurityChip kind={r.kind} />
                </TableCell>
                <TableCell align="right" sx={{ whiteSpace: 'nowrap' }}>
                  {formatRate(r.rate)}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </Box>
  );
}

/** The running pods of a workload and how they are in the mesh, e.g. `2, ambient`. */
function Pods({ cluster, workload }: { cluster: string; workload: any }) {
  const { query, list } = useCoveredList(K8s.ResourceClasses.Pod, {
    cluster,
    namespace: workload.metadata.namespace,
    labelSelector: selectorText(workload?.jsonData?.spec?.selector ?? {}),
  });
  const [all] = query;
  if (list.state === 'unreadable') return <>Not readable</>;
  if (list.state === 'loading' || !all) return <>…</>;
  // Pods that ended, such as evicted ones, are kept by Kubernetes but do not run.
  const pods = all.filter((p: any) => !podFinished(p));
  const modes = [...new Set(pods.map((p: any) => podMode(p)))];
  return (
    <>
      {list.state === 'partial' ? `At least ${pods.length}` : pods.length}
      {modes.length ? `, ${modes.join(' and ')}` : ''}
    </>
  );
}

/**
 * Name and value rows, as Headlamp's NameValueTable shows them, with a label column
 * sized to its labels: that table's grid squeezes them in a narrow panel.
 */
function Rows({ rows }: { rows: { name: string; value: ReactNode }[] }) {
  return (
    <Box
      component="dl"
      sx={{
        display: 'grid',
        gridTemplateColumns: 'max-content 1fr',
        columnGap: 3,
        m: 0,
        '& > *': { py: 1, borderBottom: '1px solid', borderColor: 'divider', m: 0 },
        '& > dt': { color: 'text.secondary' },
        '& > dd': { overflowWrap: 'anywhere' },
      }}
    >
      {rows.map(r => (
        <Fragment key={r.name}>
          <dt>{r.name}</dt>
          <dd>{r.value}</dd>
        </Fragment>
      ))}
    </Box>
  );
}

/** The activity of a cluster's map. */
const activityId = (cluster: string) => `istio-traffic-map-details-${cluster}`;

/** Closes the side panel of a cluster's map, as when its map is folded away. */
export function closeDetails(cluster: string) {
  Activity.close(activityId(cluster));
}

/**
 * Shows the details of the selection in a Headlamp activity, set up as Headlamp sets up
 * the details of a Pod or a Service: where its settings put details (right by default),
 * temporary until clicked into, so a click elsewhere closes it, and minimized by
 * Headlamp when the page changes. The viewer can dock it, go full screen or minimize
 * it. The content follows the selection; closing it clears the selection. Each
 * cluster's map has its own.
 */
export function useDetailsActivity(
  cluster: string,
  panel: { title: string; content: ReactNode } | null,
  onClosed: () => void
) {
  const id = activityId(cluster);
  const open = useSelector((s: any) => !!s.activity?.activities?.[id]);
  const location = useSelector((s: any) => s.drawerMode?.detailsDrawerLocation ?? 'split-right');
  // Back on the map after another page, nothing is selected any more: it is closed.
  const launched = useRef(open);
  useEffect(() => {
    if (launched.current && !open) {
      launched.current = false;
      onClosed();
      return;
    }
    if (!panel) {
      if (launched.current) Activity.close(id);
      launched.current = false;
      return;
    }
    const content = <Box sx={{ p: 2 }}>{panel.content}</Box>;
    if (launched.current) {
      Activity.update(id, { title: panel.title, content });
      return;
    }
    launched.current = true;
    Activity.launch({
      id,
      // Headlamp's kind for resource details; not in this version's types yet.
      ...({ kind: 'details' } as {}),
      title: panel.title,
      content,
      location,
      temporary: true,
      icon: <Icon icon="mdi:transit-connection-variant" width="100%" height="100%" />,
      cluster,
    });
  });
}

export function NodeDetails(props: {
  node: TrafficNode;
  traffic: NodeTraffic;
  /** The cluster of the map: its links, lookups and pods are there. */
  cluster: string;
  workloads: Workloads;
  /** Where its remote peers lead, with several clusters selected. */
  maps?: RemoteMaps | null;
  onOpenNamespace: (namespace: string) => void;
  onUnfold: (foldId: string) => void;
  onLocate: (peer: string) => void;
  /** The 24 h chart of one direction, drawn at the top of its column. */
  history?: (dir: 'in' | 'out') => ReactNode;
}) {
  const { node, traffic, cluster, workloads, maps } = props;
  const map = maps?.mapOf(node.id);
  const workloadList = (
    <Box sx={{ display: 'flex', flexDirection: 'column' }}>
      {traffic.workloads.map(w => (
        <PeerLink key={w} peer={w} cluster={cluster} workloads={workloads} />
      ))}
    </Box>
  );
  const rows: { name: string; value: ReactNode }[] = [];
  const fold = node.foldOf;
  if (fold) {
    rows.push({
      name: fold.side === 'out' ? 'Destinations of' : 'Sources of',
      value: <PeerLink peer={fold.node} cluster={cluster} workloads={workloads} maps={maps} />,
    });
  } else if (node.app) {
    rows.push({ name: 'App', value: `${node.namespace}/${node.name}` });
    rows.push({ name: 'Workloads', value: workloadList });
  } else if (node.kind === 'workload') {
    const object = workloads.get(node.id);
    rows.push({
      name: object?.kind ?? 'Workload',
      value: <PeerLink peer={node.id} cluster={cluster} workloads={workloads} />,
    });
    if (object) rows.push({ name: 'Pods', value: <Pods cluster={cluster} workload={object} /> });
  } else if (node.kind === 'namespace') {
    rows.push({
      name: 'Namespace',
      value: <PeerLink peer={node.id} cluster={cluster} workloads={workloads} />,
    });
    if (node.opened) rows.push({ name: 'Workloads', value: workloadList });
    else if (node.count) rows.push({ name: 'Workloads', value: node.count });
  } else if (node.kind === 'remote') {
    rows.push({ name: 'Cluster', value: remoteCluster(node.id) });
    if (maps && map) {
      rows.push({
        name: 'Map',
        value: (
          <MapLink maps={maps} cluster={map}>
            {map}
          </MapLink>
        ),
      });
    }
    rows.push({ name: 'Peers', value: 'Workloads of another cluster of the mesh' });
  } else {
    rows.push({
      name: 'Peers',
      value: node.id === OUTSIDE_IN ? 'Sources outside the mesh' : 'Destinations outside the mesh',
    });
  }
  if (!fold) {
    rows.push({ name: 'In', value: formatRate(traffic.inRate) });
    rows.push({ name: 'Out', value: formatRate(traffic.outRate) });
  }
  return (
    <>
      <Rows rows={rows} />
      {node.kind === 'namespace' && !node.opened && (
        <Button
          sx={{ mt: 2 }}
          variant="outlined"
          size="small"
          onClick={() => props.onOpenNamespace(node.id)}
        >
          Show its workloads
        </Button>
      )}
      {fold && (
        <Button
          sx={{ mt: 2 }}
          variant="outlined"
          size="small"
          onClick={() => props.onUnfold(node.id)}
        >
          Show these peers
        </Button>
      )}
      {fold ? (
        <PeerTable
          title="Peers"
          rows={traffic[fold.side]}
          cluster={cluster}
          workloads={workloads}
          maps={maps}
        />
      ) : (
        // In and Out side by side when each gets the width of its peer table (Peer,
        // Security and Rate on one line), one above the other otherwise, each with its
        // 24 h and its peers.
        <Box
          sx={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 420px), 1fr))',
            columnGap: 3,
            mt: 3,
          }}
        >
          {(['in', 'out'] as const).map(dir => (
            <Box key={dir} sx={{ minWidth: 0 }}>
              <Typography variant="h5" gutterBottom>
                {dir === 'in' ? 'In' : 'Out'}
              </Typography>
              {props.history?.(dir)}
              <PeerTable
                rows={traffic[dir]}
                cluster={cluster}
                workloads={workloads}
                maps={maps}
                onLocate={props.onLocate}
              />
            </Box>
          ))}
        </Box>
      )}
    </>
  );
}

export function EdgeDetails(props: {
  edge: TrafficEdge;
  rows: FlowRow[];
  /** The cluster of the map: its links, lookups and pods are there. */
  cluster: string;
  workloads: Workloads;
  /** Where its remote ends lead, with several clusters selected. */
  maps?: RemoteMaps | null;
  /** The 24 h chart of the edge, below its rows. */
  history?: ReactNode;
}) {
  const { edge, rows, cluster, workloads, maps } = props;
  const link = (peer: string) => (
    <PeerLink peer={peer} cluster={cluster} workloads={workloads} maps={maps} />
  );
  const end = (id: string) => (isFold(id) ? 'Folded peers' : link(id));
  return (
    <>
      <Rows
        rows={[
          { name: 'From', value: end(edge.source) },
          { name: 'To', value: end(edge.target) },
          { name: 'Security', value: <SecurityChip kind={edge.kind} /> },
          { name: 'Rate', value: formatRate(edge.rate) },
        ]}
      />
      {props.history && <Box mt={3}>{props.history}</Box>}
      <Box mt={3}>
        <Typography variant="h5" gutterBottom>
          Flows
        </Typography>
        <Table size="small">
          <TableHead>
            <TableRow>
              <TableCell>Source</TableCell>
              <TableCell>Destination</TableCell>
              <TableCell align="right">Rate</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {rows.map(r => (
              <TableRow key={`${r.source}>${r.target}`}>
                <TableCell sx={{ overflowWrap: 'anywhere' }}>{link(r.source)}</TableCell>
                <TableCell sx={{ overflowWrap: 'anywhere' }}>{link(r.target)}</TableCell>
                <TableCell align="right" sx={{ whiteSpace: 'nowrap' }}>
                  {formatRate(r.rate)}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </Box>
    </>
  );
}
