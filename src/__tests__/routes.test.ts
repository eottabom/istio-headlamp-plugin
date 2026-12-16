// @vitest-environment node
// Headlamp's `lib/k8s/cluster` is not in the package: the build leaves it to
// Headlamp. Under the node environment Vite passes an import it cannot
// resolve on to the module mock below, so the real resource classes load.
import { readFileSync } from 'fs';
import { join } from 'path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@kinvolk/headlamp-plugin/lib/k8s/cluster', () => ({ KubeObject: class {} }));

import * as resources from '../resources';
import { detailRouteName, IstioObject, listRouteName, ROUTE_PREFIX } from '../resources/base';

const classes = Object.entries(resources).filter(
  (entry): entry is [string, typeof IstioObject] =>
    typeof entry[1] === 'function' && entry[1].prototype instanceof IstioObject
);

const source = (file: string) => readFileSync(join(process.cwd(), file), 'utf8');

// The registry registers each kind under the route names its class gives.
const registeredClasses = [
  ...source('src/registry/resources.tsx').matchAll(/^ {4}cls: (\w+),$/gm),
].map(m => m[1]);

// The plugin's own pages, registered beside the kinds.
const pageRouteNames = [
  ...source('src/registry/register.tsx').matchAll(/name: `\$\{ROOT\}-([a-z-]+)`/g),
].map(m => `istio-${m[1]}`);

describe('Istio resource routes', () => {
  it('registers a page for every kind it links to', () => {
    expect([...registeredClasses].sort()).toEqual(classes.map(([name]) => name).sort());
  });

  // Headlamp resolves a link by route name first; a path only matches by a
  // deprecated fallback, with a warning per link.
  it.each(classes)('links %s by route name, not by path', (_name, cls) => {
    expect(cls.detailsRoute).toBe(detailRouteName(cls.urlSegment));
    expect(cls.listRoute).toBe(listRouteName(cls.urlSegment));
    expect(cls.detailsRoute.startsWith(ROUTE_PREFIX)).toBe(false);
  });

  it('gives each kind route names of its own', () => {
    expect(pageRouteNames).toContain('istio-overview');
    const segments = classes.map(([, cls]) => cls.urlSegment);
    expect(segments.every(Boolean)).toBe(true);
    const names = classes.map(([, cls]) => cls.listRoute.toLowerCase());
    // Headlamp matches route names regardless of case.
    expect(new Set([...names, ...pageRouteNames]).size).toBe(
      names.length + new Set(pageRouteNames).size
    );
  });
});
