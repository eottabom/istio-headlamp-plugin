/**
 * React Flow nodes, edges and controls of the Traffic Map. Styles are copied from
 * Headlamp's Map (frontend/src/components/resourceMap) so both look the same.
 */
import { Icon } from '@iconify/react';
import { Box, Button, ButtonGroup, Tooltip } from '@mui/material';
import { alpha, styled, Theme, useTheme } from '@mui/material/styles';
import {
  BaseEdge,
  EdgeLabelRenderer,
  EdgeProps,
  Handle,
  NodeProps,
  Position,
  useInternalNode,
  useNodeId,
  useReactFlow,
  useStore,
  ViewportPortal,
} from '@xyflow/react';
import { memo, ReactNode } from 'react';
import { EdgeKind, Hidden, MIN_SHARE, TrafficEdge, TrafficNode } from '../lib/trafficGraph';
import { ARROW, BOX_TITLE, drawRoute, Route } from '../lib/trafficLayout';
import { formatRate } from '../lib/trafficParse';

/** Headlamp hands its Map icons to plugins at runtime only. */
const MapIcon = (window as any).pluginLib?.ResourceMap?.KubeIcon;

/** A colour of the Map's palette, which gives each group of kinds its own hue. */
const hue = (h: number, chroma = 0.12) => `oklch(67.85% ${chroma} ${h})`;
const KIND_COLOR: Record<TrafficNode['kind'] | 'app', string> = {
  // One family of blues, so the orange of edges without mTLS stands out.
  namespace: hue(265),
  workload: hue(225),
  app: hue(195),
  // Outside the mesh: a quiet slate, and a dotted border.
  'outside-in': hue(250, 0.03),
  'outside-out': hue(250, 0.03),
  fold: hue(215, 0),
};

/** A colour of KIND_COLOR, see-through. */
const tint = (color: string, percent: number) => color.replace(')', ` / ${percent}%)`);

/** An icon on a tinted circle, as the Map draws its own. */
function TintedIcon(props: { icon: string; color: string; size: string }) {
  return (
    <Box
      sx={{
        flexShrink: 0,
        width: props.size,
        height: props.size,
        borderRadius: '50%',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        color: props.color,
        background: tint(props.color, 12),
      }}
    >
      <Icon icon={props.icon} width="60%" height="60%" />
    </Box>
  );
}

/** Kinds the Map has no colour for, and draws as a grey Pod or a grey dashed square. */
const OWN_ICONS: Record<string, [string, string]> = {
  Namespace: ['mdi:folder-outline', KIND_COLOR.namespace],
};

/** The Map's icons, with our own for the kinds it draws grey. */
const KubeIcon =
  MapIcon &&
  ((props: { kind: string; width: string; height: string }) =>
    OWN_ICONS[props.kind] ? (
      <TintedIcon
        icon={OWN_ICONS[props.kind][0]}
        color={OWN_ICONS[props.kind][1]}
        size={props.width}
      />
    ) : (
      <MapIcon {...props} />
    ));

/** Opacity of what is outside the selection: on a dark page 0.3 all but hides it. */
const fadedOpacity = (theme: Theme) => (theme.palette.mode === 'dark' ? 0.45 : 0.3);

/**
 * From the Map's GraphView.css: React Flow gives group nodes a border and a grey
 * background, which the Map removes.
 */
export const MAP_CSS = `
.istio-traffic-map .react-flow__node { transition: transform 0.15s; }
.istio-traffic-map .react-flow__node:not(.parent):hover { z-index: 1 !important; }
.istio-traffic-map .react-flow__node-group,
.istio-traffic-map .react-flow__node-group.selected {
  border: unset; color: unset; background: unset; box-shadow: none; padding: 0;
}
`;

export interface NodeData {
  node: TrafficNode;
  /** Kubernetes kind of a workload, when known. */
  objKind?: string;
  faded?: boolean;
  [key: string]: unknown;
}

export interface EdgeData {
  edge: TrafficEdge;
  route?: Route;
  /** From edgeStyle. */
  look: { color: string; dash?: string };
  faded?: boolean;
  /** Rates are shown on the edges of the selected node only. */
  showRate?: boolean;
  [key: string]: unknown;
}

// The Map's KubeObjectNode, with names on up to two lines.
const Container = styled('div')<{ selected?: boolean; count?: number; tone?: string }>(
  ({ theme, selected, count = 0, tone }) => {
    const card = (offset: string, z: string) => ({
      content: `''`,
      position: 'absolute' as const,
      width: '100%',
      height: '100%',
      left: offset,
      top: offset,
      zIndex: z,
      background: theme.palette.background.paper,
      border: '1px solid',
      borderColor: theme.palette.divider,
      borderRadius: '10px',
    });
    return {
      position: 'absolute',
      width: '100%',
      height: '100%',
      boxSizing: 'border-box',
      display: 'flex',
      alignItems: 'center',
      gap: '8px',
      padding: '10px',
      cursor: 'pointer',
      background: theme.palette.background.paper,
      borderRadius: '10px',
      border: '1px solid',
      // Tinted by the colour of its kind; darker under the pointer.
      borderColor: selected
        ? theme.palette.action.active
        : tone
        ? tint(tone, 40)
        : theme.palette.divider,
      ':hover': {
        borderColor: selected
          ? undefined
          : tone
          ? tint(tone, 80)
          : alpha(theme.palette.action.active, 0.2),
        boxShadow: '4px 4px 6px rgba(0,0,0,0.06)',
      },
      // A namespace node holding several workloads looks stacked, as in the Map.
      '::before': count > 1 ? card('5px', '-1') : undefined,
      '::after': count > 2 ? card('9px', '-2') : undefined,
    };
  }
);

const CircleBadge = styled('div')(({ theme }) => ({
  position: 'absolute',
  right: 0,
  top: 0,
  width: '32px',
  height: '32px',
  margin: theme.spacing(-1),
  borderRadius: '50%',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  background: theme.palette.background.paper,
  boxShadow: '1px 1px 5px rgba(0,0,0,0.08)',
  border: '1px solid',
  borderColor: theme.palette.divider,
  color: theme.typography.caption.color,
}));

const Name = styled('div')({
  lineHeight: 1.25,
  overflowWrap: 'anywhere',
  display: '-webkit-box',
  WebkitLineClamp: 2,
  WebkitBoxOrient: 'vertical',
  overflow: 'hidden',
});

const KIND_TEXT: Record<TrafficNode['kind'], string> = {
  namespace: 'Namespace',
  workload: 'Workload',
  'outside-in': 'External, in',
  'outside-out': 'External, out',
  fold: 'Folded',
};

/** Icons of our own; a namespace goes through KubeIcon, which takes ours from OWN_ICONS. */
const OTHER_ICONS: Partial<Record<TrafficNode['kind'], string>> = {
  'outside-in': 'mdi:earth',
  'outside-out': 'mdi:earth',
  // Our own blue rather than the Map's teal, like the other kinds on this map.
  workload: 'mdi:cube-outline',
  fold: 'mdi:layers-outline',
};

const BADGE_TEXT = (n: TrafficNode) =>
  n.kind === 'fold'
    ? `${n.count} peers folded into this node`
    : `${n.count} workloads of this namespace in these flows`;

/** Shown on hover for the nodes a double-click opens. */
const HINT: Partial<Record<TrafficNode['kind'], string>> = {
  namespace: 'Double-click to show its workloads',
  fold: 'Double-click to unfold',
};

export const TrafficNodeView = memo(({ data, selected }: NodeProps) => {
  const theme = useTheme();
  const { node, objKind, faded } = data as NodeData;
  const kind = node.app ? 'App' : objKind ?? KIND_TEXT[node.kind];
  const icon = node.app ? 'mdi:apps' : OTHER_ICONS[node.kind];
  const color = KIND_COLOR[node.app ? 'app' : node.kind];
  return (
    <Tooltip title={HINT[node.kind] ?? ''} enterDelay={400} disableInteractive>
      <Container
        selected={selected}
        count={node.count}
        tone={color}
        style={{
          opacity: faded ? fadedOpacity(theme) : 1,
          // A light wash of the colour of its kind, laid over the solid background so
          // edges behind the node stay hidden.
          backgroundImage: `linear-gradient(${tint(color, 6)}, ${tint(color, 6)})`,
          // Outside the mesh: dotted, apart from the dashes of edges without mTLS.
          borderStyle: node.kind.startsWith('outside') ? 'dotted' : undefined,
        }}
      >
        <Handle type="target" position={Position.Top} style={{ opacity: 0 }} />
        <Handle type="source" position={Position.Bottom} style={{ opacity: 0 }} />
        {!!node.count && <CircleBadge title={BADGE_TEXT(node)}>{node.count}</CircleBadge>}
        {!icon && KubeIcon ? (
          <KubeIcon width="42px" height="42px" kind={kind} />
        ) : (
          <TintedIcon icon={icon ?? 'mdi:cube-outline'} color={color} size="42px" />
        )}
        <Box sx={{ overflow: 'hidden' }}>
          <Box sx={{ opacity: 0.8, fontSize: 14 }}>{kind}</Box>
          <Name>{node.name}</Name>
        </Box>
      </Container>
    </Tooltip>
  );
});

// The Map's GroupNode.
const Frame = styled('div')(({ theme }) => ({
  width: '100%',
  height: '100%',
  background: alpha(theme.palette.background.paper, 0.6),
  border: '1px solid',
  borderColor: theme.palette.divider,
  borderRadius: theme.spacing(1.5),
}));

const Title = styled('div')(({ theme }) => ({
  position: 'absolute',
  top: 0,
  left: 0,
  // Above the edges (zIndex 3 when selected).
  zIndex: 4,
  // Clicks reach the box below.
  pointerEvents: 'none',
  boxSizing: 'border-box',
  display: 'flex',
  alignItems: 'center',
  gap: '4px',
  margin: '6px 8px',
  padding: '2px 4px',
  borderRadius: theme.spacing(0.75),
  background: theme.palette.background.paper,
  fontSize: '16px',
  whiteSpace: 'nowrap',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
}));

/**
 * The title of a namespace box, drawn above the edges: they reach the nodes of the box
 * through it, and pass behind it instead of through the words. It lets clicks and the
 * pointer through, so the full name of a cut title shows from the box below it.
 */
function FrameLabel({ title, children }: { title: string; children: ReactNode }) {
  const node = useInternalNode(useNodeId() ?? '');
  const width = node?.measured.width;
  return (
    <>
      <Box
        title={title}
        sx={{ position: 'absolute', top: 0, left: 0, right: 0, height: BOX_TITLE }}
      />
      {node && (
        <ViewportPortal>
          <Title
            style={{
              transform: `translate(${node.internals.positionAbsolute.x}px, ${node.internals.positionAbsolute.y}px)`,
              maxWidth: width ? width - 16 : undefined,
            }}
          >
            {children}
          </Title>
        </ViewportPortal>
      )}
    </>
  );
}

export const NamespaceGroup = memo(({ data }: NodeProps) => {
  const { label } = data as { label: string };
  return (
    <Frame style={{ cursor: 'pointer' }} title="Click to show the traffic of the whole namespace">
      <FrameLabel title={label}>
        {KubeIcon && <KubeIcon kind="Namespace" width="24px" height="24px" />}
        <Box sx={{ opacity: 0.8 }}>Namespace</Box>
        <Box sx={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{label}</Box>
      </FrameLabel>
    </Frame>
  );
});

/** The edge kinds, in the order of the filter chips, the legend and the panel's charts. */
export const EDGE_KINDS: EdgeKind[] = ['mtls', 'no-mtls', 'unknown'];

/** The name of each edge kind, on the map, in its legend and in the side panel. */
export const EDGE_TEXT: Record<EdgeKind, string> = {
  mtls: 'mTLS',
  'no-mtls': 'No mTLS',
  unknown: 'mTLS not reported',
};

/**
 * Colour and dash of each edge kind: mTLS keeps the Map's grey, an unreported policy the
 * same grey dotted, and only plaintext the warning colour.
 */
export function edgeStyle(kind: EdgeKind, theme: Theme): { color: string; dash?: string } {
  if (kind === 'no-mtls') return { color: theme.palette.warning.main, dash: '6 4' };
  const color = alpha(theme.palette.action.active, 0.8);
  return kind === 'unknown' ? { color, dash: '1 4' } : { color };
}

export const TrafficEdgeView = memo((props: EdgeProps) => {
  const theme = useTheme();
  const { edge, route, look, faded, showRate } = props.data as EdgeData;
  // Without a layout, straight down from the bottom of its source to the top of its target.
  const { path, head, spots } = drawRoute(
    route ?? {
      from: { x: props.sourceX, y: props.sourceY },
      tip: { x: props.targetX, y: props.targetY },
      via: [],
      arrow: ARROW,
      ends: [0, 0],
      label: { x: props.sourceX, y: props.sourceY },
    }
  );
  const label = route?.label ?? spots[0];
  const { color, dash } = look;
  return (
    <>
      <BaseEdge
        id={props.id}
        path={path}
        style={{
          stroke: color,
          strokeWidth: edge.kind === 'no-mtls' ? 2 : 1.5,
          strokeDasharray: dash,
          strokeLinecap: 'round',
          opacity: faded ? fadedOpacity(theme) : 1,
        }}
      />
      <path
        d={head}
        fill={color}
        stroke={color}
        strokeWidth={1}
        strokeLinejoin="round"
        opacity={faded ? fadedOpacity(theme) : 1}
      />
      {showRate && (
        <EdgeLabelRenderer>
          <Box
            sx={{
              position: 'absolute',
              transform: `translate(-50%, -50%) translate(${label.x}px, ${label.y}px)`,
              pointerEvents: 'none',
              // Above the edges of the selection (zIndex 3), or they show through it, and
              // above namespace titles (zIndex 4).
              zIndex: 5,
              px: 0.75,
              py: 0.25,
              borderRadius: 1,
              fontSize: 12,
              whiteSpace: 'nowrap',
              bgcolor: 'background.paper',
              color: edge.kind === 'no-mtls' ? color : 'text.primary',
              border: '1px solid',
              borderColor: edge.kind === 'no-mtls' ? color : 'divider',
            }}
          >
            {formatRate(edge.rate)}
          </Box>
        </EdgeLabelRenderer>
      )}
    </>
  );
});

// The Map's GraphControlButton and GraphControls.
function ControlButton(props: {
  children: ReactNode;
  title: string;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <Button
      variant="contained"
      color="primary"
      title={props.title}
      disabled={props.disabled}
      onClick={props.onClick}
      sx={{
        width: '32px',
        height: '32px',
        minWidth: '32px',
        padding: 0,
        borderRadius: '50%',
        fontSize: 'x-small',
        '> svg': { width: '14px', height: '14px' },
      }}
    >
      {props.children}
    </Button>
  );
}

export function MapControls() {
  const { zoomIn, zoomOut, zoomTo, fitView } = useReactFlow();
  const minZoom = useStore(s => s.transform[2] <= s.minZoom);
  const maxZoom = useStore(s => s.transform[2] >= s.maxZoom);
  return (
    <Box display="flex" gap={1} flexDirection="column">
      <ButtonGroup
        orientation="vertical"
        variant="contained"
        sx={{ borderRadius: '40px', '> .MuiButtonGroup-grouped': { minWidth: '32px' } }}
      >
        <ControlButton title="Zoom in" disabled={maxZoom} onClick={() => zoomIn()}>
          <Icon icon="mdi:plus" />
        </ControlButton>
        <ControlButton title="Zoom out" disabled={minZoom} onClick={() => zoomOut()}>
          <Icon icon="mdi:minus" />
        </ControlButton>
      </ButtonGroup>
      <ControlButton title="Fit to screen" onClick={() => fitView({ padding: 0.1, duration: 150 })}>
        <Icon icon="mdi:fit-to-screen" />
      </ControlButton>
      <ControlButton title="Zoom to 100%" onClick={() => zoomTo(1, { duration: 150 })}>
        100%
      </ControlButton>
    </Box>
  );
}

const PANEL_SX = {
  display: 'flex',
  gap: 2,
  px: 1.5,
  py: 0.75,
  fontSize: 13,
  borderRadius: 1,
  bgcolor: 'background.paper',
  border: '1px solid',
  borderColor: 'divider',
};

/** How many flows Fold and Hide keep from being drawn on their own. */
export function HiddenFlows({ hidden }: { hidden: Hidden }) {
  const total = hidden.folded + hidden.small;
  if (!total) return null;
  const causes = [
    hidden.folded && `${hidden.folded} folded`,
    hidden.small && `${hidden.small} under ${MIN_SHARE * 100}%`,
  ].filter(Boolean);
  return (
    <Box sx={PANEL_SX}>
      {total} flow{total > 1 ? 's' : ''} hidden ({causes.join(', ')})
    </Box>
  );
}

export function Legend() {
  const theme = useTheme();
  return (
    // On a narrow screen the entries wrap to the next row, each kept on one line.
    <Box sx={{ ...PANEL_SX, flexWrap: 'wrap', rowGap: 0.5 }}>
      {EDGE_KINDS.map(kind => {
        const { color, dash } = edgeStyle(kind, theme);
        return (
          <Box
            key={kind}
            sx={{ display: 'flex', alignItems: 'center', gap: 0.75, whiteSpace: 'nowrap' }}
          >
            <svg width="28" height="8" aria-hidden="true">
              <line
                x1="2"
                y1="4"
                x2="26"
                y2="4"
                stroke={color}
                strokeWidth={2}
                strokeDasharray={dash}
                strokeLinecap="round"
              />
            </svg>
            {EDGE_TEXT[kind]}
          </Box>
        );
      })}
    </Box>
  );
}
