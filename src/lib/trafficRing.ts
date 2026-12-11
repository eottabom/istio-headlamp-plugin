/**
 * The ring around a Traffic Map card: its bytes split by security, as arcs.
 *
 * Kept free of Headlamp and React imports so it can be tested without a cluster.
 */
import { EDGE_KINDS, EdgeKind } from './trafficGraph';

/**
 * The least an arc of the ring takes, in degrees, so a small share still shows: on a
 * ring of radius 24 about 6 px.
 */
export const MIN_ARC = 15;

/** An arc of the ring: degrees clockwise from 12 o'clock. */
export interface Arc {
  kind: EdgeKind;
  start: number;
  end: number;
}

/**
 * The arcs of a ring, in the order of EDGE_KINDS, leaving out kinds with no bytes;
 * none at all with no bytes. Each takes at least MIN_ARC, and the others share the
 * rest in proportion, so a larger share never draws smaller than another.
 */
export function shareArcs(security: Record<EdgeKind, number>): Arc[] {
  const kinds = EDGE_KINDS.filter(k => security[k] > 0);
  const total = kinds.reduce((n, k) => n + security[k], 0);
  if (!(total > 0)) return [];
  const shares = kinds.map(k => (security[k] / total) * 360);
  // Raise the smallest to MIN_ARC one by one, until the rest, scaled down, all reach it.
  const raised = new Set<number>();
  let degrees = shares;
  for (;;) {
    const rest = shares.reduce((n, d, i) => (raised.has(i) ? n : n + d), 0);
    const scale = (360 - MIN_ARC * raised.size) / rest;
    degrees = shares.map((d, i) => (raised.has(i) ? MIN_ARC : d * scale));
    const short = degrees.findIndex((d, i) => !raised.has(i) && d < MIN_ARC);
    if (short < 0 || kinds.length === 1) break;
    raised.add(short);
  }
  let at = 0;
  return kinds.map((kind, i) => {
    const arc = { kind, start: at, end: at + degrees[i] };
    at += degrees[i];
    return arc;
  });
}

const f = (n: number) => Math.round(n * 100) / 100;

/**
 * An SVG path of one arc of a circle, clockwise from 12 o'clock. A whole circle draws
 * nothing as an arc, since it starts and ends at one point: draw a circle instead.
 */
export function arcPath(cx: number, cy: number, r: number, start: number, end: number): string {
  const at = (deg: number) => {
    const rad = (deg * Math.PI) / 180;
    return `${f(cx + r * Math.sin(rad))} ${f(cy - r * Math.cos(rad))}`;
  };
  const large = end - start > 180 ? 1 : 0;
  return `M ${at(start)} A ${r} ${r} 0 ${large} 1 ${at(end)}`;
}

/** A ring in words, for screen readers. */
export function shareText(
  security: Record<EdgeKind, number>,
  names: Record<EdgeKind, string>
): string {
  const kinds = EDGE_KINDS.filter(k => security[k] > 0);
  const total = kinds.reduce((n, k) => n + security[k], 0);
  if (!(total > 0)) return 'No traffic shown';
  const parts = kinds.map(k => {
    const percent = (security[k] / total) * 100;
    // Rounded, a share of a mix never reads 0% or 100%.
    const shown = percent < 1 ? '<1' : percent > 99 && percent < 100 ? '>99' : Math.round(percent);
    return `${names[k]} ${shown}%`;
  });
  // The security chips can hide some kinds: the shares are of what is shown.
  return `${parts.join(', ')} of the traffic shown`;
}
