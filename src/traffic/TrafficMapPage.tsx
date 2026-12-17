/**
 * Traffic Map: flows between namespaces, then between the workloads of the selected
 * namespaces, from Istio's standard metrics. Drawn with the building blocks of
 * Headlamp's Map so it looks and behaves like it.
 */
import { Icon } from '@iconify/react';
import { K8s } from '@kinvolk/headlamp-plugin/lib';
import {
  Loader,
  NamespacesAutocomplete,
  SectionBox,
  SectionHeader,
} from '@kinvolk/headlamp-plugin/lib/CommonComponents';
import {
  Alert,
  Autocomplete,
  Box,
  Breadcrumbs,
  Button,
  ButtonBase,
  Chip,
  CircularProgress,
  Link,
  Menu,
  MenuItem,
  TextField,
  Tooltip,
  Typography,
} from '@mui/material';
import { styled, ThemeProvider, useTheme } from '@mui/material/styles';
import {
  Background,
  BackgroundVariant,
  Controls,
  Edge,
  Node,
  Panel,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  useStoreApi,
  useUpdateNodeInternals,
} from '@xyflow/react';
import reactFlowCss from '@xyflow/react/dist/base.css?inline';
import {
  Fragment,
  ReactNode,
  Ref,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useDispatch, useSelector } from 'react-redux';
import { Link as RouterLink, useHistory, useLocation } from 'react-router-dom';
import { PrometheusState, usePrometheus } from '../lib/prometheus';
import {
  endpointLabel,
  EndpointOrigin,
  PrometheusEndpoint,
  proxyPath,
  Search,
  searchText,
} from '../lib/prometheusParse';
import { SETTINGS_URL } from '../lib/settings';
import {
  buildGraph,
  bySecurity,
  defaultGroupBy,
  drawnNode,
  EDGE_KINDS,
  edgeFlows,
  edgeFocus,
  EdgeKind,
  focusGraph,
  FOLD_OVER,
  GraphView,
  GroupBy,
  historyTarget,
  levelOf,
  MIN_SHARE,
  Near,
  neighbourhood,
  NodeTotals,
  nodeTotals,
  nodeTraffic,
  openedNamespace,
  structureKey,
  TrafficGraph,
  TrafficNode,
  walkTo,
} from '../lib/trafficGraph';
import { edgeWidth, groupId, Layout, layoutGraph, NODE_H, NODE_W } from '../lib/trafficLayout';
import { isRemote, mapOfRemote } from '../lib/trafficParse';
import {
  DEFAULT_WINDOW,
  flowHistoryQuery,
  historyQuery,
  Window,
  WINDOWS,
} from '../lib/trafficQuery';
import { useCoveredList } from '../lib/useReadScope';
import {
  EDGE_TEXT,
  EdgeData,
  edgeStyle,
  HiddenFlows,
  Legend,
  MAP_CSS,
  MapControls,
  NamespaceGroup,
  NodeData,
  TrafficEdgeView,
  TrafficNodeView,
} from './elements';
import { HistoryChart } from './HistoryCharts';
import {
  closeDetails,
  EdgeDetails,
  NodeDetails,
  RemoteMaps,
  useDetailsActivity,
  Workloads,
} from './TrafficDetails';
import { readClusterId, useTrafficData } from './useTrafficData';
import { useTrafficHistory } from './useTrafficHistory';

const nodeTypes = { traffic: TrafficNodeView, group: NamespaceGroup };
const edgeTypes = { traffic: TrafficEdgeView };
/** Over this many edges, the map draws them faint until a node is hovered or selected. */
const BUSY_EDGES = 40;
/** The least zoom of the map, as Headlamp's Map has. */
const MIN_ZOOM = 0.1;
/** The most time between the clicks of a double-click, in ms. */
const DOUBLE_CLICK = 400;
/** Nodes a double-click opens: a namespace, and a fold of peers. */
const OPENS = new Set(['namespace', 'fold']);
/** The height of each map when several clusters are selected. */
const MULTI_HEIGHT = '80vh';
const GROUP_BY: [GroupBy, string][] = [
  ['namespace', 'Namespace'],
  ['workload', 'Workload'],
  ['app', 'App'],
];

/** Headlamp loads React Flow's styles with its own Map only: bring them, and the Map's. */
function useMapCss() {
  useEffect(() => {
    if (document.getElementById('istio-traffic-map-css')) return;
    const style = document.createElement('style');
    style.id = 'istio-traffic-map-css';
    style.textContent = reactFlowCss + MAP_CSS;
    document.head.appendChild(style);
  }, []);
}

// The Map's theme: grey primary chips and buttons.
function MapTheme({ children }: { children: ReactNode }) {
  return (
    <ThemeProvider
      theme={(outer: any) => ({
        ...outer,
        palette: {
          ...outer.palette,
          primary:
            outer.palette.mode === 'light'
              ? { main: '#555', contrastText: '#fff', light: '#666', dark: '#444' }
              : { main: '#fafafa', contrastText: '#444', light: '#fff', dark: '#f0f0f0' },
        },
      })}
    >
      {children}
    </ThemeProvider>
  );
}

// The Map's chip group and toggle chip.
const ChipGroup = styled(Box)({
  display: 'flex',
  '.MuiChip-root': { borderRadius: 0 },
  '.MuiChip-root:first-of-type': { borderRadius: '16px 0 0 16px' },
  '.MuiChip-root:last-of-type': { borderRadius: '0 16px 16px 0' },
});

function ChipToggle(props: {
  label: string;
  active: boolean;
  onClick: () => void;
  /** What it does, when the label does not say. */
  hint?: string;
}) {
  const chip = (
    <Chip
      label={props.label}
      color={props.active ? 'primary' : undefined}
      variant={props.active ? 'filled' : 'outlined'}
      icon={props.active ? <Icon icon="mdi:check" /> : undefined}
      onClick={props.onClick}
      sx={{ lineHeight: '2' }}
    />
  );
  return props.hint ? (
    <Tooltip title={props.hint} describeChild>
      {chip}
    </Tooltip>
  ) : (
    chip
  );
}

function WindowChip({ value, onChange }: { value: Window; onChange: (w: Window) => void }) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  return (
    <>
      <Chip
        label={`Last ${value}`}
        variant="outlined"
        onClick={e => setAnchor(e.currentTarget)}
        sx={{ lineHeight: '2' }}
      />
      <Menu anchorEl={anchor} open={!!anchor} onClose={() => setAnchor(null)}>
        {WINDOWS.map(w => (
          <MenuItem
            key={w}
            selected={w === value}
            onClick={() => {
              onChange(w);
              setAnchor(null);
            }}
          >
            Last {w}
          </MenuItem>
        ))}
      </Menu>
    </>
  );
}

const MISSING_TEXT: Record<
  Exclude<PrometheusState['state'], 'ok' | 'checking' | 'unset' | 'invalid'>,
  string
> = {
  empty:
    'Prometheus answers but has no Istio metrics. Check that it scrapes ztunnel or the sidecars.',
  forbidden: 'Not allowed to read Prometheus: this needs get on services/proxy in its namespace.',
  unreachable: 'Prometheus does not answer at this address.',
};

const ORIGIN_TEXT: Record<EndpointOrigin, string> = {
  setting: 'set in this plugin',
  'prometheus-plugin': "the Prometheus plugin's address",
  detected: 'found in the cluster',
};

const source = (prom: { endpoint: PrometheusEndpoint; origin: EndpointOrigin }) =>
  `${endpointLabel(prom.endpoint)} (${ORIGIN_TEXT[prom.origin]})`;

const settingLink = (
  <Link component={RouterLink} to={SETTINGS_URL} color="inherit" underline="always">
    Prometheus setting
  </Link>
);

/**
 * Why no well-known Prometheus was found: none there, or the search was partial or could
 * not run.
 */
function unsetText(search: Search): string {
  const lead = 'The map reads Istio metrics from a Prometheus-compatible service. None is set';
  if (search.denied && !search.answered) {
    return `${lead}, and reading Services is not allowed, so no well-known one could be looked for: set its address.`;
  }
  if (search.denied) {
    return `${lead}, and a Service read was not allowed, so the search was partial and found none: set its address.`;
  }
  if (search.failed) {
    return `${lead}, and a Service read failed, so the search did not finish: set its address or try again.`;
  }
  return `${lead} for this cluster and no well-known one was found: set its address.`;
}

/** Which Prometheus the map reads, or why it reads none and what is needed. */
function PrometheusStatus({ prom }: { prom: PrometheusState }) {
  if (prom.state === 'checking') return <Loader title="Looking for Prometheus" />;
  if (prom.state === 'ok') return null;
  const text =
    prom.state === 'invalid'
      ? `The address set for this cluster, ${prom.address}, is not namespace/service:port ` +
        'with an optional /path, so the map does not look for another one.'
      : prom.state === 'unset'
      ? `${unsetText(prom.search)} Tried: ${searchText(prom.search)}.`
      : prom.search
      ? `${MISSING_TEXT[prom.state]} Tried: ${searchText(prom.search)}; shown: ${source(prom)}.`
      : `${MISSING_TEXT[prom.state]} Tried: ${source(prom)}.`;
  return (
    <SectionBox>
      <Alert severity={prom.state === 'forbidden' || prom.state === 'invalid' ? 'error' : 'info'}>
        {text} {settingLink}
      </Alert>
    </SectionBox>
  );
}

/** Where the data comes from: an info icon, with a link to the setting. */
function SourceInfo({ prom, ms }: { prom: PrometheusState; ms?: number }) {
  if (prom.state !== 'ok') return null;
  const text = `Data: ${source(prom)}${ms ? `, read in ${ms} ms` : ''}.`;
  const others = prom.others?.length
    ? `Also with Istio metrics, maybe the same Prometheus behind another Service: ` +
      `${prom.others.map(endpointLabel).join(', ')}. ` +
      'If the one read holds only part of the traffic, set the right one.'
    : '';
  return (
    <Tooltip
      title={
        <>
          <div>{text}</div>
          {others && <div>{others}</div>}
          {settingLink}
        </>
      }
    >
      <Box component="span" sx={{ display: 'inline-flex', cursor: 'help' }} aria-label={text}>
        <Icon icon="mdi:information-outline" width="20px" />
      </Box>
    </Tooltip>
  );
}

/**
 * The Deployments, StatefulSets and DaemonSets of one selected namespace in `cluster`,
 * by `ns/name`, for the kind shown above a workload's name.
 */
function WorkloadObjects(props: {
  cluster: string;
  namespace: string;
  onChange: (namespace: string, objects: Workloads) => void;
}) {
  const { cluster, namespace, onChange } = props;
  const scope = { namespace, cluster };
  const [deployments] = useCoveredList(K8s.ResourceClasses.Deployment, scope).query;
  const [statefulSets] = useCoveredList(K8s.ResourceClasses.StatefulSet, scope).query;
  const [daemonSets] = useCoveredList(K8s.ResourceClasses.DaemonSet, scope).query;
  useEffect(() => {
    const objects: Workloads = new Map();
    for (const o of [...(deployments ?? []), ...(statefulSets ?? []), ...(daemonSets ?? [])]) {
      objects.set(`${namespace}/${o.metadata.name}`, o);
    }
    onChange(namespace, objects);
  }, [deployments, statefulSets, daemonSets]);
  return null;
}

/**
 * Headlamp's namespace filter, sorted. Headlamp keeps it in the URL too
 * (`?namespace=a b`), so a change goes to both, as its own selector does.
 */
function useSelectedNamespaces(): [string[], (namespaces: string[]) => void] {
  const selected: Set<string> | undefined = useSelector((s: any) => s.filter?.namespaces);
  const dispatch = useDispatch();
  const history = useHistory();
  const location = useLocation();
  const list = useMemo(() => [...(selected ?? [])].sort(), [selected]);
  const set = (namespaces: string[]) => {
    const params = new URLSearchParams(location.search);
    if (namespaces.length) params.set('namespace', namespaces.join(' '));
    else params.delete('namespace');
    history.push({ pathname: location.pathname, search: params.toString() });
    dispatch({ type: 'filter/setNamespaceFilter', payload: namespaces });
  };
  return [list, set];
}

interface Laid {
  key: string;
  layout: Layout;
}

/**
 * The layout of `drawn`, kept while only rates change, so nodes do not jump on a
 * refresh. That of the whole map is kept apart from that of a part of it: leaving
 * Selection only goes back to the whole map without laying it out again.
 */
function useStableLayout(drawn: TrafficGraph, whole: TrafficGraph): Laid {
  const cached = useRef<{ whole?: Laid; part?: Laid }>({});
  const key = structureKey(drawn);
  const slot = drawn === whole ? 'whole' : 'part';
  if (cached.current[slot]?.key !== key) cached.current[slot] = { key, layout: layoutGraph(drawn) };
  return cached.current[slot]!;
}

/** Graph and layout -> React Flow nodes and edges: boxes below, then edges, then nodes. */
function toFlow(
  graph: TrafficGraph,
  layout: Layout,
  near: Near | null,
  selected: string | null,
  workloads: Workloads,
  theme: any,
  totals: Map<string, NodeTotals>,
  maxRate: number
): { nodes: Node[]; edges: Edge[] } {
  const nodes: Node[] = [...layout.groups].map(([id, b]) => ({
    id,
    type: 'group',
    position: { x: b.x, y: b.y },
    style: { width: b.w, height: b.h },
    data: { label: id.slice('group:'.length) },
    selectable: false,
    zIndex: 0,
  }));
  for (const n of graph.nodes) {
    const p = layout.nodes.get(n.id)!;
    const box = n.namespace ? layout.groups.get(groupId(n.namespace)) : undefined;
    const data: NodeData = {
      node: n,
      objKind: workloads.get(n.id)?.kind,
      faded: !!near && !near.nodes.has(n.id),
      totals: totals.get(n.id),
    };
    nodes.push({
      id: n.id,
      type: 'traffic',
      position: box ? { x: p.x - box.x, y: p.y - box.y } : p,
      parentId: box ? groupId(n.namespace!) : undefined,
      data,
      selected: n.id === selected,
      width: NODE_W,
      height: NODE_H,
      zIndex: 2,
    });
  }
  const edges: Edge[] = graph.edges.map(e => {
    const width = edgeWidth(e.rate, maxRate);
    const data: EdgeData = {
      edge: e,
      route: layout.edges.get(e.id),
      look: edgeStyle(e.kind, theme, width),
      width,
      faded: near ? !near.edges.has(e.id) : graph.edges.length > BUSY_EDGES,
      showRate: !!near?.edges.has(e.id),
    };
    return {
      id: e.id,
      source: e.source,
      target: e.target,
      type: 'traffic',
      data,
      selectable: false,
      // Above the namespace boxes, whose background would wash them out.
      zIndex: near?.edges.has(e.id) ? 3 : 1,
    };
  });
  return { nodes, edges };
}

/**
 * How much of the canvas a side panel covers from the right: Headlamp draws a panel
 * snapped to the right over the page. One over all of the canvas is left out.
 */
function coveredRight(box: HTMLElement | null): number {
  if (!box) return 0;
  const c = box.getBoundingClientRect();
  let covered = 0;
  for (const p of document.querySelectorAll('[role="complementary"] > *')) {
    const r = p.getBoundingClientRect();
    const beside = r.top < c.bottom && r.bottom > c.top && r.left > c.left + c.width / 4;
    if (beside && r.left < c.right) covered = Math.max(covered, c.right - r.left);
  }
  return covered;
}

/**
 * A node as Find lists it: a workload with its namespace, as it is named elsewhere, and
 * each side of the mesh's edge by the way its traffic goes.
 */
function nodeLabel(n: TrafficNode): string {
  if (n.kind === 'outside-in') return `${n.name}, in`;
  if (n.kind === 'outside-out') return `${n.name}, out`;
  return n.kind === 'workload' && n.namespace ? `${n.namespace}/${n.name}` : n.name;
}

function Centered({ children }: { children: ReactNode }) {
  return (
    <Box
      sx={{
        position: 'absolute',
        top: '50%',
        left: '50%',
        transform: 'translate(-50%, -50%)',
        zIndex: 5,
      }}
    >
      {children}
    </Box>
  );
}

/** What the toolbar sets, for every cluster's map. */
interface MapSettings {
  shown: Set<EdgeKind>;
  groupBy: GroupBy;
  fold: boolean;
  hideSmall: boolean;
  rateWindow: Window;
  /** Counts the clicks on Refresh: each map reads again when it changes. */
  refreshes: number;
}

/** How a map's read is going, for the toolbar's Refresh button. */
interface MapStatus {
  ready: boolean;
  loading: boolean;
  /** Whether its traffic has a peer in another cluster of the mesh. */
  remote: boolean;
}

/**
 * The toolbar of the page, shared by every cluster's map: the namespaces are
 * Headlamp's filter, so the rest is shared too.
 */
function MapToolbar(props: {
  /** The toolbar, which a map scrolled to is kept under while it sticks. */
  barRef: Ref<HTMLDivElement>;
  settings: MapSettings;
  loading: boolean;
  /** Whether a drawn map has a Prometheus to read again. */
  refreshable: boolean;
  onGroupBy: (g: GroupBy) => void;
  onFlip: (k: EdgeKind) => void;
  onFold: () => void;
  onHideSmall: () => void;
  onWindow: (w: Window) => void;
  onRefresh: () => void;
}) {
  const { settings, loading, refreshable } = props;
  return (
    // Kept in view while the page scrolls down to another cluster's map.
    <Box
      ref={props.barRef}
      padding={2}
      pb={1}
      display="flex"
      gap={1}
      alignItems="center"
      flexWrap="wrap"
      sx={{
        // Not on a phone, where it wraps to four rows and would take a third of the screen.
        position: { xs: 'static', sm: 'sticky' },
        top: 0,
        // Above the maps, under Headlamp's side panels (4 and up).
        zIndex: 2,
        bgcolor: 'background.default',
      }}
    >
      <NamespacesAutocomplete />
      <Box sx={{ fontSize: '14px', marginLeft: 1 }}>Group By</Box>
      <ChipGroup>
        {GROUP_BY.map(([g, label]) => (
          <ChipToggle
            key={g}
            label={label}
            active={settings.groupBy === g}
            onClick={() => props.onGroupBy(g)}
          />
        ))}
      </ChipGroup>
      <ChipGroup>
        {EDGE_KINDS.map(k => (
          <ChipToggle
            key={k}
            label={EDGE_TEXT[k]}
            active={settings.shown.has(k)}
            onClick={() => props.onFlip(k)}
          />
        ))}
      </ChipGroup>
      <ChipGroup>
        <ChipToggle
          label={`Fold > ${FOLD_OVER} peers`}
          active={settings.fold}
          onClick={props.onFold}
        />
        <ChipToggle
          label={`Hide < ${MIN_SHARE * 100}%`}
          active={settings.hideSmall}
          onClick={props.onHideSmall}
        />
      </ChipGroup>
      <WindowChip value={settings.rateWindow} onChange={props.onWindow} />
      <Button
        size="small"
        disabled={loading || !refreshable}
        startIcon={
          loading ? <CircularProgress size={14} color="inherit" /> : <Icon icon="mdi:refresh" />
        }
        onClick={props.onRefresh}
      >
        Refresh
      </Button>
    </Box>
  );
}

/**
 * A cluster's section when several are selected: a frame titled by the cluster, whose
 * title folds the map away (not drawn, its traffic not read) and back.
 */
function ClusterFrame(props: {
  /** The frame, which a remote cluster's node scrolls to. */
  frameRef: (frame: HTMLDivElement | null) => void;
  cluster: string;
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  const { cluster, open } = props;
  return (
    <Box
      ref={props.frameRef}
      sx={{ mx: 2, mb: 2, border: 1, borderColor: 'divider', borderRadius: 1, overflow: 'hidden' }}
    >
      <Typography variant="h6" component="h2" sx={{ m: 0 }}>
        <Tooltip
          title={open ? 'Fold this map' : 'Show this map'}
          placement="bottom-start"
          describeChild
        >
          <ButtonBase
            onClick={props.onToggle}
            aria-expanded={open}
            sx={{
              width: '100%',
              justifyContent: 'flex-start',
              gap: 1,
              px: 2,
              py: 1,
              font: 'inherit',
              borderBottom: open ? 1 : 0,
              borderColor: 'divider',
              '&:hover': { bgcolor: 'action.hover' },
            }}
          >
            <Icon icon={open ? 'mdi:chevron-down' : 'mdi:chevron-right'} />
            {cluster}
          </ButtonBase>
        </Tooltip>
      </Typography>
      {open && props.children}
    </Box>
  );
}

/**
 * Reads the Istio cluster ID of a cluster for the page, its map drawn or folded, so that
 * another map's remote node can lead to it. Null when its Prometheus has no answer to
 * give, undefined while a failed read leaves it unknown; a Refresh asks again for an ID
 * not found.
 */
function ClusterIdReader(props: {
  cluster: string;
  refreshes: number;
  onId: (cluster: string, id: string | null | undefined) => void;
}) {
  const { cluster, onId } = props;
  const prom = usePrometheus(cluster);
  const prefix = prom.state === 'ok' ? proxyPath(prom.endpoint) : null;
  const found = prom.state !== 'checking';
  useEffect(() => {
    if (!found) return;
    if (!prefix) {
      onId(cluster, null);
      return;
    }
    // A read for a Prometheus since replaced is dropped.
    let live = true;
    readClusterId(cluster, prefix).then(id => {
      if (live) onId(cluster, id);
    });
    return () => {
      live = false;
    };
  }, [found, prefix, props.refreshes]);
  return null;
}

/** The map of one cluster: its own Prometheus, query, lists and side panel. */
function TrafficCanvas(props: {
  cluster: string;
  multi: boolean;
  settings: MapSettings;
  onStatus: (cluster: string, status: MapStatus) => void;
  /** Where its remote peers lead, with several clusters selected. */
  maps: RemoteMaps | null;
}) {
  const { cluster, multi, settings, onStatus } = props;
  const { shown, groupBy, fold, hideSmall, rateWindow } = settings;
  const theme = useTheme();
  const flow = useReactFlow();
  const store = useStoreApi();
  const updateNodeInternals = useUpdateNodeInternals();
  const prom = usePrometheus(cluster);
  const [namespaces, setNamespaces] = useSelectedNamespaces();
  // Fold nodes opened by a double-click, until the namespaces change.
  const [unfolded, setUnfolded] = useState(new Set<string>());
  const [selected, setSelected] = useState<string | null>(null);
  const [selectedEdge, setSelectedEdge] = useState<string | null>(null);
  // The nodes walked to with Selection only, each a peer of the one before.
  const [trail, setTrail] = useState<string[]>([]);
  const [hovered, setHovered] = useState<string | null>(null);
  const hoverTimer = useRef<ReturnType<typeof setTimeout>>();
  // Draw only the selection and its peers, laid out on their own; next to Find, as a
  // panel snapped to the right covers the end of the toolbar.
  const [focusOnly, setFocusOnly] = useState(false);
  /*
   * Double-clicks are told from clicks by hand: the first click selects the node and
   * fades the others, and React Flow then loses the native double-click.
   */
  const lastClick = useRef<{ id: string; at: number } | null>(null);
  // Counted up by what picks a node to be brought into view: Find, the trail, a peer's
  // locate; the view is fitted once for each.
  const [fitAsked, setFitAsked] = useState(0);
  const fitDone = useRef(fitAsked);
  const [objectsByNs, setObjectsByNs] = useState<Record<string, Workloads>>({});

  const view: GraphView = useMemo(
    () => ({
      namespaces: new Set(namespaces),
      kinds: shown,
      groupBy,
      foldOver: fold ? FOLD_OVER : 0,
      unfolded,
      minShare: hideSmall ? MIN_SHARE : 0,
    }),
    [namespaces, shown, groupBy, fold, unfolded, hideSmall]
  );
  const traffic = useTrafficData(
    cluster,
    prom.state === 'ok' ? proxyPath(prom.endpoint) : null,
    levelOf(view),
    namespaces,
    rateWindow
  );
  // Only a click after mounting: a map unfolded after a refresh reads once, not twice.
  const refreshes = useRef(settings.refreshes);
  useEffect(() => {
    if (settings.refreshes === refreshes.current) return;
    refreshes.current = settings.refreshes;
    traffic.refresh();
  }, [settings.refreshes]);
  const ready = prom.state === 'ok';
  const loading = traffic.status === 'loading';
  const remote = useMemo(
    () => traffic.flows.some(f => isRemote(f.source) || isRemote(f.target)),
    [traffic.flows]
  );
  useEffect(() => onStatus(cluster, { ready, loading, remote }), [ready, loading, remote]);

  // A node gone from under a still mouse is never left: its hover goes with the map.
  useEffect(() => {
    setSelected(null);
    setSelectedEdge(null);
    setTrail([]);
    clearTimeout(hoverTimer.current);
    setHovered(null);
    setUnfolded(new Set());
  }, [namespaces.join(',')]);

  const workloads: Workloads = useMemo(
    () => new Map(namespaces.flatMap(ns => [...(objectsByNs[ns] ?? [])])),
    [objectsByNs, namespaces]
  );
  const graph = useMemo(() => buildGraph(traffic.flows, view), [traffic.flows, view]);
  /*
   * What the selection, or else the node under the mouse, brings forward: found on the
   * whole map, so that a peer drawn with Selection only still knows its own peers.
   */
  const near = useMemo(
    () => edgeFocus(graph, selectedEdge) ?? neighbourhood(graph, selected),
    [graph, selected, selectedEdge]
  );
  const hoverNear = useMemo(
    () => (near || !graph.nodes.some(n => n.id === hovered) ? null : neighbourhood(graph, hovered)),
    [graph, near, hovered]
  );
  /** How long a second click of a double-click may still come on the selection, in ms. */
  const doubleClickLeft = (id: string | null) => {
    const click = lastClick.current;
    const kind = graph.nodes.find(n => n.id === id)?.kind;
    return click?.id === id && OPENS.has(kind ?? '') ? DOUBLE_CLICK - (Date.now() - click.at) : 0;
  };
  /*
   * What Selection only draws: the selection's peers, but for a node a double-click
   * opens, only once a second click can no longer come, so that it stays under the
   * pointer until then.
   */
  const [focusNear, setFocusNear] = useState<Near | null>(null);
  const wasFocusOnly = useRef(focusOnly);
  useLayoutEffect(() => {
    // Turned on, it draws the selection there is now.
    const toggled = wasFocusOnly.current !== focusOnly;
    wasFocusOnly.current = focusOnly;
    const left = toggled ? 0 : doubleClickLeft(selected);
    if (left <= 0) {
      setFocusNear(near);
      return;
    }
    const t = setTimeout(() => setFocusNear(near), left);
    return () => clearTimeout(t);
  }, [near, focusOnly]);
  const drawn = useMemo(
    () => (focusOnly ? focusGraph(graph, focusNear) : graph),
    [graph, focusOnly, focusNear]
  );
  const { key, layout } = useStableLayout(drawn, graph);
  // Widths are against the busiest edge of the whole map, whatever is drawn.
  const maxRate = useMemo(() => graph.edges.reduce((max, e) => Math.max(max, e.rate), 0), [graph]);
  // What each card shows, counted as its panel counts it.
  const totals = useMemo(
    () => nodeTotals(traffic.flows, view, graph.nodes),
    [traffic.flows, view, graph.nodes]
  );
  const { nodes, edges } = useMemo(
    () => toFlow(drawn, layout, near ?? hoverNear, selected, workloads, theme, totals, maxRate),
    [drawn, layout, near, hoverNear, selected, workloads, theme, totals, maxRate]
  );
  // A namespace box clicked stands for the namespace.
  const selectedNode =
    graph.nodes.find(n => n.id === selected) ??
    (selected ? openedNamespace(graph, selected) ?? undefined : undefined);
  // Read only while a node is selected; fold and outside nodes have none.
  const target = selectedNode ? historyTarget(selectedNode, view) : null;
  const edge = graph.edges.find(e => e.id === selectedEdge);
  // An edge has a history when both its ends do (not fold or outside nodes).
  const [from, to] = (edge ? [edge.source, edge.target] : []).map(id => {
    const n = graph.nodes.find(x => x.id === id);
    return n ? historyTarget(n, view) : null;
  });
  const edgeQuery = from && to ? flowHistoryQuery(from, to) : null;
  const history = useTrafficHistory(
    cluster,
    prom.state === 'ok' ? proxyPath(prom.endpoint) : null,
    target ? historyQuery(target) : edgeQuery
  );
  const select = (id: string | null, fit = false) => {
    if (fit && id) setFitAsked(n => n + 1);
    setSelected(id);
    setSelectedEdge(null);
    setTrail(t => (!id ? [] : focusOnly ? walkTo(t, id, graph) : [id]));
  };
  const selectEdge = (id: string) => {
    setSelected(null);
    setSelectedEdge(id);
    setTrail([]);
  };
  /*
   * A selection folded, grouped or filtered away is dropped, not brought back later;
   * not while the map is read, as it is empty until then.
   */
  useEffect(() => {
    const reading = traffic.status === 'idle' || traffic.status === 'loading';
    if (!reading && (selected || selectedEdge) && !near) select(null);
  }, [near, traffic.status]);
  // Hovering waits a moment, so that crossing the map does not flash every node met.
  const hover = (id: string | null) => {
    clearTimeout(hoverTimer.current);
    hoverTimer.current = setTimeout(() => setHovered(id), 80);
  };
  useEffect(() => () => clearTimeout(hoverTimer.current), []);
  const unfold = (id: string) => {
    select(null);
    setUnfolded(prev => new Set(prev).add(id));
  };
  const nameOf = (id: string) => graph.nodes.find(n => n.id === id)?.name ?? id;
  const nodeRates = selectedNode ? nodeTraffic(traffic.flows, view, selectedNode) : null;
  // The charts end with the rates the map read, at the time it read them.
  const now = (rows: { kind: EdgeKind; rate: number }[]) =>
    traffic.at ? { at: traffic.at.getTime(), rates: bySecurity(rows) } : undefined;
  useDetailsActivity(
    cluster,
    selectedNode && nodeRates
      ? {
          title: selectedNode.name,
          content: (
            <NodeDetails
              node={selectedNode}
              maps={props.maps}
              traffic={nodeRates}
              cluster={cluster}
              workloads={workloads}
              onOpenNamespace={ns => setNamespaces([ns])}
              onUnfold={unfold}
              onLocate={peer => {
                const id = drawnNode(graph, peer, selectedNode.id);
                if (id) select(id, true);
              }}
              history={
                target
                  ? dir => (
                      <HistoryChart
                        history={history}
                        dir={dir}
                        kinds={shown}
                        now={now(nodeRates[dir])}
                      />
                    )
                  : undefined
              }
            />
          ),
        }
      : edge
      ? {
          title: `${nameOf(edge.source)} → ${nameOf(edge.target)}`,
          content: (
            <EdgeDetails
              edge={edge}
              maps={props.maps}
              rows={edgeFlows(traffic.flows, view, graph, edge)}
              cluster={cluster}
              workloads={workloads}
              history={
                edgeQuery ? (
                  <HistoryChart
                    history={history}
                    dir="in"
                    kinds={new Set([edge.kind])}
                    now={now([edge])}
                    label="Flow, last 24 h"
                  />
                ) : undefined
              }
            />
          ),
        }
      : null,
    () => select(null)
  );

  /*
   * The one place the view moves. It is fitted to the whole drawing when that changes,
   * not when only the rates do, or to the selection and its peers when there is one;
   * with Selection only, to what is left of the last selection once it is cleared. A
   * selection picked from Find, the trail or a peer's locate is brought into view; one
   * clicked on the map stays where it is, the view moved only to keep it clear of the
   * side panel. The nodes are measured again first: React Flow draws an edge once it
   * has measured both its ends, and when two maps load together it sometimes misses
   * that first measure for good.
   */
  const fitted = useRef<{ key: string; near: Near | null; shown: boolean }>({
    key: '',
    near: null,
    shown: false,
  });
  // Bumped when the canvas narrows or widens just after a selection, as its panel opens.
  const [resized, setResized] = useState(0);
  const lastResized = useRef(resized);
  useEffect(() => {
    // With Selection only, the new selection is drawn first: the view moves after that,
    // also when it draws the same nodes as the last one.
    if (focusOnly && focusNear !== near) return;
    // The view moves only once a second click of a double-click can no longer come.
    const t = setTimeout(() => {
      const fit = fitAsked !== fitDone.current;
      fitDone.current = fitAsked;
      updateNodeInternals(nodes.map(n => n.id));
      const before = fitted.current;
      const changed = key !== before.key;
      const reflow = resized !== lastResized.current;
      lastResized.current = resized;
      // Clear of the breadcrumbs and Find above, and of a panel drawn over the right.
      const box = canvasBox.current?.getBoundingClientRect();
      const inset = {
        top: 96,
        left: 24,
        bottom: 24,
        right: coveredRight(canvasBox.current) + 24,
      };
      const padding = {
        top: `${inset.top}px`,
        left: `${inset.left}px`,
        bottom: `${inset.bottom}px`,
        right: `${inset.right}px`,
      } as const;
      /*
       * A selection wider than the zoom floor lets in, such as a workload calling a
       * hundred of its own namespace, which are never folded, takes the floor down with
       * it until it is cleared.
       */
      const isDrawn = (id: string) => drawn.nodes.some(n => n.id === id);
      const show = (all: string[]) => {
        const ids = all.filter(isDrawn);
        if (!ids.length) return;
        const bounds = flow.getNodesBounds(ids);
        const needed =
          box && bounds.width && bounds.height
            ? Math.min(
                (box.width - inset.left - inset.right) / bounds.width,
                (box.height - inset.top - inset.bottom) / bounds.height
              )
            : MIN_ZOOM;
        const floor = Math.min(MIN_ZOOM, Math.max(needed, 0.001));
        store.getState().setMinZoom(floor);
        flow.fitView({
          nodes: ids.map(id => ({ id })),
          padding,
          minZoom: floor,
          maxZoom: 1,
          duration: 200,
        });
      };
      // Moved no further than it takes to bring the nodes clear of the edges and panel.
      const reveal = (ids: string[]) => {
        if (!box || !ids.length) return;
        const b = flow.getNodesBounds(ids);
        const { x, y, zoom } = flow.getViewport();
        const into = (at: number, size: number, from: number, to: number) =>
          at < from ? from - at : at + size > to ? Math.max(to - (at + size), from - at) : 0;
        const dx = into(b.x * zoom + x, b.width * zoom, inset.left, box.width - inset.right);
        const dy = into(b.y * zoom + y, b.height * zoom, inset.top, box.height - inset.bottom);
        if (dx || dy) flow.setViewport({ x: x + dx, y: y + dy, zoom }, { duration: 200 });
      };
      // What is left of the last selection on the map now drawn, if anything.
      const kept = (on: Near | null) => [...(on?.nodes ?? [])].filter(isDrawn);
      // A node, a namespace by its box, or an edge by its ends.
      const clicked = () => {
        const edge = drawn.edges.find(e => e.id === selectedEdge);
        if (edge) return [edge.source, edge.target];
        if (!selected) return [];
        return [selected, groupId(selected)]
          .filter(id => isDrawn(id) || layout.groups.has(id))
          .slice(0, 1);
      };
      const ids = [...(near?.nodes ?? [])];
      fitted.current = { key, near, shown: false };
      if (!near) store.getState().setMinZoom(MIN_ZOOM);
      if (near && (fit || changed || (reflow && before.shown))) {
        show(ids);
        fitted.current.shown = true;
      } else if (changed && focusOnly && kept(before.near).length) show(kept(before.near));
      else if (changed) {
        store.getState().setMinZoom(MIN_ZOOM);
        flow.fitView({ padding, duration: 150 });
      } else reveal(clicked());
    }, Math.max(50, doubleClickLeft(selected)));
    return () => clearTimeout(t);
  }, [key, selected, selectedEdge, resized, fitAsked, focusNear]);
  const canvasBox = useRef<HTMLDivElement>(null);
  const selectedAt = useRef(0);
  useEffect(() => {
    selectedAt.current = Date.now();
  }, [selected, selectedEdge]);
  useEffect(() => {
    const box = canvasBox.current;
    if (!box) return;
    // It calls back once on observing, and many times while a panel slides in.
    let first = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const observer = new ResizeObserver(() => {
      if (first) {
        first = false;
        return;
      }
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (Date.now() - selectedAt.current < 1500) setResized(n => n + 1);
      }, 100);
    });
    observer.observe(box);
    return () => {
      observer.disconnect();
      clearTimeout(timer);
    };
  }, [prom.state === 'ok']);

  if (prom.state !== 'ok') {
    return <PrometheusStatus prom={prom} />;
  }

  const selectedName = selectedNode?.name;
  const nsText = `Namespace${namespaces.length > 1 ? 's' : ''} ${namespaces.join(', ')}`;
  const home = () => {
    select(null);
    setNamespaces([]);
  };

  return (
    // The canvas: under the toolbar, the rest of the page or a fixed height per cluster.
    <Box
      className="istio-traffic-map"
      sx={{
        display: 'flex',
        flexDirection: 'column',
        ...(multi ? { height: MULTI_HEIGHT, flexShrink: 0 } : { flexGrow: 1, minHeight: 0 }),
      }}
    >
      {namespaces.map(ns => (
        <WorkloadObjects
          key={ns}
          cluster={cluster}
          namespace={ns}
          onChange={(n, o) => setObjectsByNs(prev => ({ ...prev, [n]: o }))}
        />
      ))}
      <Box ref={canvasBox} sx={{ flexGrow: 1, position: 'relative' }}>
        <ReactFlow
          nodes={nodes}
          edges={edges}
          nodeTypes={nodeTypes}
          edgeTypes={edgeTypes}
          nodesDraggable={false}
          nodesConnectable={false}
          nodesFocusable={false}
          minZoom={MIN_ZOOM}
          maxZoom={2}
          zoomOnDoubleClick={false}
          onNodeClick={(_e, n) => {
            if (n.type === 'group') {
              select((n.data as { label: string }).label);
              return;
            }
            if (n.type !== 'traffic') return;
            const now = Date.now();
            const double =
              lastClick.current?.id === n.id && now - lastClick.current.at < DOUBLE_CLICK;
            lastClick.current = { id: n.id, at: now };
            const { node } = n.data as NodeData;
            if (double && node.kind === 'namespace') setNamespaces([node.id]);
            else if (double && node.kind === 'fold') unfold(node.id);
            else select(n.id);
          }}
          onEdgeClick={(_e, e) => selectEdge(e.id)}
          onPaneClick={() => select(null)}
          onNodeMouseEnter={(_e, n) => n.type === 'traffic' && hover(n.id)}
          onNodeMouseLeave={(_e, n) => n.type === 'traffic' && hover(null)}
          proOptions={{ hideAttribution: true }}
        >
          <Background variant={BackgroundVariant.Dots} color={theme.palette.divider} size={2} />
          <Controls showInteractive={false} showFitView={false} showZoom={false}>
            <MapControls />
          </Controls>
          <Panel position="top-left">
            <Breadcrumbs>
              {namespaces.length || selectedName ? (
                <Link component="button" onClick={home}>
                  Home
                </Link>
              ) : (
                <Typography>Home</Typography>
              )}
              {namespaces.length > 0 &&
                (selectedName ? (
                  <Link component="button" onClick={() => select(null)}>
                    {nsText}
                  </Link>
                ) : (
                  <Typography>{nsText}</Typography>
                ))}
              {focusOnly && trail.length > 1
                ? trail.map((id, i) =>
                    i < trail.length - 1 ? (
                      <Link key={id} component="button" onClick={() => select(id, true)}>
                        {nameOf(id)}
                      </Link>
                    ) : (
                      <Typography key={id}>{nameOf(id)}</Typography>
                    )
                  )
                : selectedName && <Typography>{selectedName}</Typography>}
            </Breadcrumbs>
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mt: 1 }}>
              <Autocomplete
                size="small"
                options={graph.nodes.filter(n => n.kind !== 'fold')}
                getOptionLabel={nodeLabel}
                getOptionKey={n => n.id}
                value={null}
                onChange={(_e, n) => n && select(n.id, true)}
                blurOnSelect
                sx={{ width: 240, bgcolor: 'background.paper' }}
                renderInput={params => (
                  <TextField
                    {...params}
                    placeholder="Find a node"
                    inputProps={{ ...params.inputProps, 'aria-label': 'Find a node' }}
                  />
                )}
              />
              <ChipToggle
                label="Selection only"
                active={focusOnly}
                onClick={() => setFocusOnly(v => !v)}
                hint="Draw only the selected node or edge and its peers; click a peer to go on"
              />
            </Box>
          </Panel>
          <Panel position="top-right">
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
              {traffic.at && (
                <Typography variant="caption" sx={{ opacity: 0.8 }}>
                  Updated {traffic.at.toLocaleTimeString()}
                </Typography>
              )}
              <SourceInfo prom={prom} ms={traffic.ms} />
            </Box>
          </Panel>
          <Panel position="bottom-right">
            <Box sx={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 1 }}>
              <HiddenFlows hidden={graph.hidden} />
              <Legend />
            </Box>
          </Panel>
          {traffic.status === 'loading' && !nodes.length && (
            <Centered>
              <Loader title="Loading" />
            </Centered>
          )}
          {traffic.status === 'error' && (
            <Centered>
              <Typography>{traffic.error}</Typography>
            </Centered>
          )}
          {traffic.status === 'ready' && !nodes.length && (
            <Centered>
              <Typography>No traffic in the last {rateWindow}.</Typography>
            </Centered>
          )}
        </ReactFlow>
      </Box>
    </Box>
  );
}

/**
 * One map per selected cluster, as Mesh Overview does: each cluster has its own
 * Prometheus, and the same `namespace/name` there is another workload. With several,
 * each cluster gets a section titled by its name, and a drawn map a fixed height. The
 * toolbar above them sets them all.
 */
export function TrafficMapPage() {
  useMapCss();
  const clusters = K8s.useSelectedClusters();
  const multi = clusters.length > 1;
  const [namespaces] = useSelectedNamespaces();
  const [shown, setShown] = useState(new Set<EdgeKind>(EDGE_KINDS));
  const [rateWindow, setRateWindow] = useState<Window>(DEFAULT_WINDOW);
  // Null until the viewer picks one; the default follows the selection.
  const [pickedGroupBy, setGroupBy] = useState<GroupBy | null>(null);
  const [fold, setFold] = useState(true);
  const [hideSmall, setHideSmall] = useState(false);
  const [refreshes, setRefreshes] = useState(0);
  const [status, setStatus] = useState<Record<string, MapStatus>>({});
  const onStatus = useCallback(
    (cluster: string, s: MapStatus) => setStatus(prev => ({ ...prev, [cluster]: s })),
    []
  );
  // The Istio cluster ID of each cluster, once read (ClusterIdReader).
  const [ids, setIds] = useState<Record<string, string | null | undefined>>({});
  const onClusterId = useCallback(
    (cluster: string, id: string | null | undefined) =>
      setIds(prev => (prev[cluster] === id ? prev : { ...prev, [cluster]: id })),
    []
  );
  const settings: MapSettings = {
    shown,
    groupBy: pickedGroupBy ?? defaultGroupBy(namespaces),
    fold,
    hideSmall,
    rateWindow,
    refreshes,
  };
  // Maps folded away by their title, which are then not drawn, their traffic not read.
  const [folded, setFolded] = useState(new Set<string>());
  const toggle = (cluster: string) => {
    const fold = !folded.has(cluster);
    // A folded map's panel would show a selection no longer drawn.
    if (fold) closeDetails(cluster);
    setFolded(prev => {
      const next = new Set(prev);
      if (fold) next.add(cluster);
      else next.delete(cluster);
      return next;
    });
  };
  const toolbar = useRef<HTMLDivElement>(null);
  const frames = useRef(new Map<string, HTMLDivElement>());
  // The cluster whose map a remote node led to, scrolled to once unfolded.
  const [shownMap, setShownMap] = useState<string | null>(null);
  const goTo = (cluster: string) => {
    setFolded(prev => {
      if (!prev.has(cluster)) return prev;
      const next = new Set(prev);
      next.delete(cluster);
      return next;
    });
    setShownMap(cluster);
  };
  useEffect(() => {
    if (!shownMap) return;
    setShownMap(null);
    const frame = frames.current.get(shownMap);
    if (!frame) return;
    // Under the toolbar while it sticks, which it does not on a phone.
    const bar = toolbar.current;
    const sticky = bar && getComputedStyle(bar).position === 'sticky';
    frame.style.scrollMarginTop = `${sticky ? bar.offsetHeight : 0}px`;
    frame.scrollIntoView({ block: 'start', behavior: 'smooth' });
    frame.querySelector<HTMLElement>('h2 button')?.focus({ preventScroll: true });
  }, [shownMap]);
  // Only the clusters selected now: one deselected keeps the ID it had.
  const selectedIds = Object.fromEntries(clusters.map(c => [c, ids[c]]));
  const mapsOf = (cluster: string): RemoteMaps | null =>
    multi ? { mapOf: peer => mapOfRemote(peer, selectedIds, cluster), goTo } : null;
  // With one cluster left, its map is drawn whatever it was before.
  const drawn = clusters.filter(c => !multi || !folded.has(c));
  // A folded map keeps the status it last had: the toolbar stays while all are folded.
  const ready = clusters.some(c => status[c]?.ready);
  const loading = drawn.some(c => status[c]?.loading);
  const refreshable = drawn.some(c => status[c]?.ready);
  // The IDs are read only once a map has a remote node to lead on.
  const remote = clusters.some(c => status[c]?.remote);
  const flip = (k: EdgeKind) =>
    setShown(prev => {
      const next = new Set(prev);
      if (!next.delete(k)) next.add(k);
      return next;
    });
  const canvas = (cluster: string) => (
    <ReactFlowProvider>
      <TrafficCanvas
        cluster={cluster}
        multi={multi}
        settings={settings}
        onStatus={onStatus}
        maps={mapsOf(cluster)}
      />
    </ReactFlowProvider>
  );

  return (
    <MapTheme>
      <Box
        sx={{
          display: 'flex',
          flexDirection: 'column',
          height: multi ? undefined : '100%',
          background: '#00000002',
        }}
      >
        <SectionHeader title="Traffic Map" />
        {multi &&
          remote &&
          clusters.map(cluster => (
            <ClusterIdReader
              key={cluster}
              cluster={cluster}
              refreshes={refreshes}
              onId={onClusterId}
            />
          ))}
        {/* Nothing to set while no map has a Prometheus to read. */}
        {ready && (
          <MapToolbar
            barRef={toolbar}
            settings={settings}
            loading={loading}
            refreshable={refreshable}
            onGroupBy={setGroupBy}
            onFlip={flip}
            onFold={() => setFold(v => !v)}
            onHideSmall={() => setHideSmall(v => !v)}
            onWindow={setRateWindow}
            onRefresh={() => setRefreshes(n => n + 1)}
          />
        )}
        {multi ? (
          clusters.map(cluster => (
            <ClusterFrame
              key={cluster}
              frameRef={frame => {
                if (frame) frames.current.set(cluster, frame);
                else frames.current.delete(cluster);
              }}
              cluster={cluster}
              open={!folded.has(cluster)}
              onToggle={() => toggle(cluster)}
            >
              {canvas(cluster)}
            </ClusterFrame>
          ))
        ) : (
          <Fragment key={clusters[0] ?? ''}>{canvas(clusters[0] ?? '')}</Fragment>
        )}
      </Box>
    </MapTheme>
  );
}
