/**
 * The last 24 h of a Traffic Map node, in the side panel: one chart for In and one for
 * Out, each at the top of its column (one chart for an edge), with a line for each edge
 * kind, styled like the map's edges. A time Prometheus has nothing for is left as a gap.
 * The last point, with a dot, is the map's rate at the time it was read.
 */
import { Box, Typography } from '@mui/material';
import { useTheme } from '@mui/material/styles';
import {
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { EDGE_KINDS, EdgeKind } from '../lib/trafficGraph';
import { formatRate, HistoryPoint, Security, withNow } from '../lib/trafficParse';
import { EDGE_TEXT, edgeStyle } from './elements';
import { TrafficHistory } from './useTrafficHistory';

const time = (t: number) =>
  new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

/** Ticks on the hours 0, 6, 12 and 18, local time. */
const sixHours = (points: HistoryPoint[]) =>
  points
    .map(p => p.t)
    .filter(t => {
      const d = new Date(t);
      return d.getMinutes() === 0 && d.getHours() % 6 === 0;
    });

/**
 * A dot on the last point only: the point at now, which a gap can leave alone, and one
 * point alone draws no line.
 */
const lastDot = (count: number, color: string) => (p: any) =>
  p.index === count - 1 && p.value !== null && p.value !== undefined ? (
    <circle key={p.key} cx={p.cx} cy={p.cy} r={3} fill={color} />
  ) : (
    <g key={p.key} />
  );

/** How the empty chart names the kinds shown, when they are not all of them. */
const QUIET: Record<EdgeKind, string> = {
  mtls: 'with mTLS',
  'no-mtls': 'without mTLS',
  unknown: 'with mTLS not reported',
};

function Chart(props: { title: string; points: HistoryPoint[]; kinds: Set<EdgeKind> }) {
  const { title, points, kinds } = props;
  const theme = useTheme();
  const shown = EDGE_KINDS.filter(k => kinds.has(k));
  if (points.every(p => !shown.some(k => p[k]))) {
    const some = shown.length && shown.length < EDGE_KINDS.length;
    const which = some ? ` ${shown.map(k => QUIET[k]).join(' or ')}` : '';
    const quiet = `No traffic${which} in the last 24 h.`;
    return (
      <Typography variant="body2" sx={{ opacity: 0.8 }}>
        {quiet}
      </Typography>
    );
  }
  return (
    <Box sx={{ height: 140 }} role="img" aria-label={title}>
      <ResponsiveContainer width="100%" height="100%">
        <LineChart data={points} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
          <CartesianGrid stroke={theme.palette.divider} vertical={false} />
          <XAxis
            dataKey="t"
            type="number"
            domain={['dataMin', 'dataMax']}
            ticks={sixHours(points)}
            tickFormatter={time}
            tick={{ fontSize: 11, fill: theme.palette.text.secondary }}
          />
          <YAxis
            tickFormatter={formatRate}
            tick={{ fontSize: 11, fill: theme.palette.text.secondary }}
            width={64}
          />
          <Tooltip
            labelFormatter={t => time(Number(t))}
            formatter={(v: number | null, name: string) => [
              v === null ? 'no data' : formatRate(v),
              EDGE_TEXT[name as EdgeKind] ?? name,
            ]}
            contentStyle={{
              background: theme.palette.background.paper,
              border: `1px solid ${theme.palette.divider}`,
              fontSize: 12,
            }}
          />
          {shown.map(k => {
            const look = edgeStyle(k, theme, 1.5);
            return (
              <Line
                key={k}
                dataKey={k}
                stroke={look.color}
                strokeDasharray={look.dash}
                strokeLinecap="round"
                strokeWidth={1.5}
                dot={lastDot(points.length, look.color)}
                isAnimationActive={false}
              />
            );
          })}
        </LineChart>
      </ResponsiveContainer>
    </Box>
  );
}

/**
 * The last 24 h of one direction of the selected node, or of the selected edge (its In),
 * read by useTrafficHistory. `label` names the chart for screen readers.
 */
export function HistoryChart(props: {
  history: TrafficHistory;
  dir: 'in' | 'out';
  /** The security chips shown on the map: only their lines are drawn. */
  kinds: Set<EdgeKind>;
  /** The map's rates of the same flows, and when they were read, drawn after the 24 h. */
  now?: { at: number; rates: Record<Security, number> };
  label?: string;
}) {
  const { history, dir, now } = props;
  const title = props.label ?? `${dir === 'in' ? 'In' : 'Out'}, last 24 h`;
  return (
    <Box>
      <Typography variant="subtitle2" component="p">
        Last 24 h
      </Typography>
      {history.status === 'loading' && (
        <Typography variant="body2" sx={{ opacity: 0.8 }}>
          Loading…
        </Typography>
      )}
      {history.status === 'error' && (
        <Typography variant="body2" color="error">
          {history.error}
        </Typography>
      )}
      {history.status === 'ready' && (
        <Chart
          title={title}
          points={now ? withNow(history.history[dir], now.at, now.rates) : history.history[dir]}
          kinds={props.kinds}
        />
      )}
    </Box>
  );
}
