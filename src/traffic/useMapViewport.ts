import { useReactFlow, useStoreApi, useUpdateNodeInternals } from '@xyflow/react';
import { useEffect, useRef, useState } from 'react';
import { Near, TrafficGraph } from '../lib/trafficGraph';
import { groupId, Layout } from '../lib/trafficLayout';

/** The map's zoom floor, unless a selection wider than it lowers it. */
export const MIN_ZOOM = 0.1;

/**
 * How much of the canvas a side panel covers from the right: Headlamp draws a panel
 * snapped to the right over the page, that of this map, of another cluster's or its own.
 * One over all of the canvas is left out.
 */
function coveredRight(box: HTMLElement): number {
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
 * The one place a map's view moves. It is fitted to the whole drawing when that changes,
 * not when only the rates do, or to the selection and its peers when there is one; with
 * Selection only, to what is left of the last selection once it is cleared. A selection
 * `askFit` is called for (picked from Find, the trail or a peer's locate) is brought into
 * view; one clicked on the map stays where it is, the view moved only to keep it clear of
 * the side panel. The nodes are measured again first: React Flow draws an edge once it
 * has measured both its ends, and when two maps load together it sometimes misses that
 * first measure for good.
 *
 * Returns the refs of the canvas, whose size it watches, and of what is drawn over its
 * top left (breadcrumbs, Find), which the view keeps clear of.
 */
export function useMapViewport(map: {
  /** Whether the canvas is drawn: until then there is nothing to watch. */
  ready: boolean;
  /** The structure of what is drawn: it changes when nodes or edges come or go. */
  key: string;
  drawn: TrafficGraph;
  layout: Layout;
  near: Near | null;
  /** What Selection only draws, which follows `near` once a double-click is ruled out. */
  focusNear: Near | null;
  focusOnly: boolean;
  selected: string | null;
  selectedEdge: string | null;
  /** How long a second click of a double-click may still come on `id`, in ms. */
  doubleClickLeft: (id: string | null) => number;
}) {
  const { ready, key, drawn, layout, near, focusNear, focusOnly, selected, selectedEdge } = map;
  const flow = useReactFlow();
  const store = useStoreApi();
  const updateNodeInternals = useUpdateNodeInternals();
  const canvasBox = useRef<HTMLDivElement>(null);
  const overlay = useRef<HTMLDivElement>(null);
  // Counted up by each call of askFit: the view is fitted once for each.
  const [fitAsked, setFitAsked] = useState(0);
  const fitDone = useRef(fitAsked);
  const fitted = useRef<{ key: string; near: Near | null; shown: boolean }>({
    key: '',
    near: null,
    shown: false,
  });
  // Bumped when the canvas narrows or widens just after a selection, as its panel opens.
  const [resized, setResized] = useState(0);
  const lastResized = useRef(resized);

  /*
   * Run on what changes the drawing, the selection or the canvas, and on focusNear
   * catching up; near, drawn, layout and focusOnly are read as they are then.
   */
  useEffect(() => {
    // With Selection only, the new selection is drawn first: the view moves after that,
    // also when it draws the same nodes as the last one.
    if (focusOnly && focusNear !== near) return;
    // The view moves only once a second click of a double-click can no longer come.
    const t = setTimeout(() => {
      const fit = fitAsked !== fitDone.current;
      fitDone.current = fitAsked;
      updateNodeInternals([...layout.groups.keys(), ...drawn.nodes.map(n => n.id)]);
      const before = fitted.current;
      const changed = key !== before.key;
      const reflow = resized !== lastResized.current;
      lastResized.current = resized;
      const box = canvasBox.current?.getBoundingClientRect();
      // Clear of what is drawn over the top left, however many lines a long trail takes,
      // and of a panel drawn over the right. Up to a third of the canvas from the top.
      const top = overlay.current?.getBoundingClientRect();
      const inset = {
        top: box && top ? Math.min(Math.max(top.bottom - box.top + 16, 24), box.height / 3) : 96,
        left: 24,
        bottom: 24,
        right: (canvasBox.current ? coveredRight(canvasBox.current) : 0) + 24,
      };
      const padding = {
        top: `${inset.top}px`,
        left: `${inset.left}px`,
        bottom: `${inset.bottom}px`,
        right: `${inset.right}px`,
      } as const;
      const isDrawn = (id: string) => drawn.nodes.some(n => n.id === id);
      /*
       * A selection wider than the zoom floor lets in, such as a workload calling a
       * hundred of its own namespace, which are never folded, takes the floor down with
       * it until it is cleared.
       */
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
        // Straight there: the default path zooms out on the way, and a second move
        // started meanwhile would keep that zoom.
        if (dx || dy) {
          flow.setViewport(
            { x: x + dx, y: y + dy, zoom },
            { duration: 200, interpolate: 'linear' }
          );
        }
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
    }, Math.max(50, map.doubleClickLeft(selected)));
    return () => clearTimeout(t);
  }, [key, selected, selectedEdge, resized, fitAsked, focusNear]);

  const selectedAt = useRef(0);
  useEffect(() => {
    selectedAt.current = Date.now();
  }, [selected, selectedEdge]);
  // Watched once the canvas is drawn.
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
  }, [ready]);

  return { canvasBox, overlay, askFit: () => setFitAsked(n => n + 1) };
}
