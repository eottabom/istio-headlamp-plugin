import { describe, expect, it } from 'vitest';
import {
  classesForClusters,
  gatewayClassOf,
  isWaypointGateway,
  splitBindings,
  splitWaypoints,
  undecidedShown,
  waypointBinding,
  waypointHandlesText,
} from '../lib/waypointClass';

const gateway = (name: string, className: string, cluster?: string) => ({
  metadata: { name, namespace: 'shop', labels: {} as Record<string, string> },
  jsonData: { spec: { gatewayClassName: className } },
  ...(cluster ? { cluster } : {}),
});

const gatewayClass = (
  name: string,
  controllerName: string,
  labels: Record<string, string> = {},
  cluster?: string
) => ({
  metadata: { name, labels },
  jsonData: { spec: { controllerName } },
  ...(cluster ? { cluster } : {}),
});

const MESH = 'istio.io/mesh-controller';

describe('isWaypointGateway', () => {
  // deploymentcontroller.go deploys by the class's controllerName, not its name.
  it('follows the GatewayClass controller, whatever the class is called', () => {
    const classes = [
      gatewayClass('custom-waypoint', MESH),
      gatewayClass('istio', 'istio.io/gateway-controller'),
    ];
    expect(isWaypointGateway(gateway('a', 'custom-waypoint'), classes)).toBe(true);
    expect(isWaypointGateway(gateway('b', 'istio'), classes)).toBe(false);
    // An istio-waypoint class pointed at another controller is no waypoint.
    expect(
      isWaypointGateway(gateway('c', 'istio-waypoint'), [gatewayClass('istio-waypoint', 'other')])
    ).toBe(false);
  });

  // With no such GatewayClass object istiod falls back to its built-in classes.
  it('takes istio-waypoint as the built-in waypoint class when no object names it', () => {
    expect(isWaypointGateway(gateway('a', 'istio-waypoint'), [])).toBe(true);
    expect(isWaypointGateway(gateway('b', 'custom-waypoint'), [])).toBe(false);
  });

  // A GatewayClass object of a built-in name may name another controller.
  it('decides no class it could not read, built-in names included', () => {
    for (const name of ['istio-waypoint', 'custom-waypoint', 'istio', 'istio-east-west']) {
      expect(isWaypointGateway(gateway('a', name), null)).toBeUndefined();
    }
  });

  it('maps the built-in names only once a read shows no such class', () => {
    expect(isWaypointGateway(gateway('a', 'istio-waypoint'), [])).toBe(true);
    expect(isWaypointGateway(gateway('b', 'istio'), [])).toBe(false);
    expect(isWaypointGateway(gateway('c', 'istio-east-west'), [])).toBe(false);
    expect(
      isWaypointGateway(gateway('d', 'istio-waypoint'), [
        gatewayClass('istio-waypoint', 'istio.io/gateway-controller'),
      ])
    ).toBe(false);
  });

  // A plain object would hand back Object.prototype.constructor.
  it('takes no class named like an Object property for a built-in one', () => {
    for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      expect(isWaypointGateway(gateway('a', name), [])).toBe(false);
      expect(waypointBinding(gateway('a', name), [])).toEqual({
        is: false,
        why: `its GatewayClass ${name} does not exist`,
      });
    }
  });

  it('reads the class from the Gateway’s own cluster', () => {
    const classes = [
      gatewayClass('custom-waypoint', 'other', {}, 'east'),
      gatewayClass('custom-waypoint', MESH, {}, 'west'),
    ];
    expect(isWaypointGateway(gateway('a', 'custom-waypoint', 'west'), classes)).toBe(true);
    expect(isWaypointGateway(gateway('a', 'custom-waypoint', 'east'), classes)).toBe(false);
    expect(gatewayClassOf(gateway('a', 'custom-waypoint', 'north'), classes)).toBeUndefined();
  });
});

describe('splitWaypoints', () => {
  it('keeps waypoints, drops other Gateways, and sets aside the undecided', () => {
    const gateways = [
      gateway('wp', 'istio-waypoint'),
      gateway('custom', 'custom-waypoint'),
      gateway('ingress', 'istio'),
    ];
    const read = [
      gatewayClass('custom-waypoint', MESH),
      gatewayClass('istio', 'istio.io/gateway-controller'),
    ];
    expect(splitWaypoints(gateways, () => read)).toEqual({
      waypoints: [gateways[0], gateways[1]],
      undecided: [],
    });
    expect(splitWaypoints(gateways, () => null)).toEqual({
      waypoints: [],
      undecided: gateways,
    });
  });

  // One cluster refusing its classes leaves another's waypoints decided.
  it('judges each Gateway by its own cluster’s classes', () => {
    const east = gateway('custom', 'custom-waypoint', 'east');
    const west = gateway('custom', 'custom-waypoint', 'west');
    const westClasses = [gatewayClass('custom-waypoint', MESH, {}, 'west')];
    expect(splitWaypoints([east, west], g => (g.cluster === 'west' ? westClasses : null))).toEqual({
      waypoints: [west],
      undecided: [east],
    });
  });
});

describe('waypointHandlesText', () => {
  it('reads the Gateway label, then its class label, then the default', () => {
    const own = { ...gateway('a', 'custom-waypoint') };
    own.metadata.labels = { 'istio.io/waypoint-for': 'all' };
    const classes = [
      gatewayClass('custom-waypoint', MESH, { 'istio.io/waypoint-for': 'workload' }),
    ];
    expect(waypointHandlesText(own, classes)).toBe('all');
    expect(waypointHandlesText(gateway('b', 'custom-waypoint'), classes)).toBe('workload');
    expect(waypointHandlesText(gateway('c', 'istio-waypoint'), classes)).toBe('service');
    expect(waypointHandlesText(gateway('d', 'custom-waypoint'), null)).toBe(
      'unknown (GatewayClasses not readable)'
    );
    // Still on their way, the classes are not unreadable.
    expect(waypointHandlesText(gateway('e', 'custom-waypoint'), null, true)).toBe('checking…');
  });

  it('reads the class label from the waypoint’s own cluster', () => {
    const classes = [
      gatewayClass('istio-waypoint', MESH, { 'istio.io/waypoint-for': 'workload' }, 'east'),
      gatewayClass('istio-waypoint', MESH, {}, 'west'),
    ];
    expect(waypointHandlesText(gateway('a', 'istio-waypoint', 'west'), classes)).toBe('service');
    expect(waypointHandlesText(gateway('a', 'istio-waypoint', 'east'), classes)).toBe('workload');
  });
});

describe('waypointBinding', () => {
  it('names the controller of a class that is not the mesh controller’s, or a missing class', () => {
    const classes = [gatewayClass('istio', 'istio.io/gateway-controller')];
    expect(waypointBinding(gateway('a', 'istio'), classes)).toEqual({
      is: false,
      why: 'its GatewayClass istio uses istio.io/gateway-controller, not istio.io/mesh-controller',
    });
    expect(waypointBinding(gateway('b', 'typo'), classes)).toEqual({
      is: false,
      why: 'its GatewayClass typo does not exist',
    });
    expect(
      waypointBinding(gateway('c', 'custom-waypoint'), [gatewayClass('custom-waypoint', MESH)])
    ).toEqual({
      is: true,
    });
  });

  it('leaves every Gateway open when the classes were not read', () => {
    for (const name of ['istio', 'istio-waypoint', 'istio-east-west', 'custom-waypoint']) {
      expect(waypointBinding(gateway('a', name), null)).toEqual({
        is: undefined,
        why: 'the GatewayClasses could not be read',
      });
    }
  });

  // An east-west gateway runs from the waypoint template: no claim either way.
  it('leaves an east-west gateway open', () => {
    const eastWest = {
      is: undefined,
      why: "its GatewayClass istio-east-west is Istio's east-west gateway class",
    };
    expect(waypointBinding(gateway('a', 'istio-east-west'), [])).toEqual(eastWest);
    expect(
      waypointBinding(gateway('b', 'mine'), [gatewayClass('mine', 'istio.io/eastwest-controller')])
    ).toEqual({ is: undefined, why: "its GatewayClass mine is Istio's east-west gateway class" });
  });
});

describe('splitBindings', () => {
  it('keys each reason by namespace and name', () => {
    const gateways = [gateway('wp', 'istio-waypoint'), gateway('ingress', 'istio')];
    expect(splitBindings(gateways, [])).toEqual({
      waypoints: [gateways[0]],
      undecided: [],
      why: { 'shop/ingress': "its GatewayClass istio is one of Istio's built-in gateway classes" },
    });
  });
});

describe('classesForClusters', () => {
  const items = [gatewayClass('custom-waypoint', MESH, {}, 'a')];

  // A cluster that refused its classes leaves only its own Gateways open.
  it('gives each Gateway its own cluster’s classes once that cluster answered in full', () => {
    const { classesFor, loading } = classesForClusters(
      items,
      { a: 'complete', b: 'unreadable' },
      'partial'
    );
    expect(loading).toBe(false);
    expect(classesFor(gateway('x', 'custom-waypoint', 'a'))).toBe(items);
    expect(classesFor(gateway('x', 'custom-waypoint', 'b'))).toBeNull();
  });

  // One cluster refusing while another is still on its way is not "unreadable" for both.
  // One cluster still answering must not hide another's refusal.
  it('tells a cluster still answering from one that refused', () => {
    const { loading, loadingFor, classesFor } = classesForClusters(
      items,
      { a: 'complete', b: 'unreadable', c: 'loading' },
      'partial'
    );
    expect(loading).toBe(true);
    const refused = gateway('x', 'custom-waypoint', 'b');
    const waiting = gateway('y', 'custom-waypoint', 'c');
    expect([loadingFor(refused), loadingFor(waiting)]).toEqual([false, true]);
    expect(undecidedShown([refused, waiting], loadingFor)).toEqual([refused]);
    expect(waypointHandlesText(refused, classesFor(refused), loadingFor(refused))).toBe(
      'unknown (GatewayClasses not readable)'
    );
    expect(waypointHandlesText(waiting, classesFor(waiting), loadingFor(waiting))).toBe(
      'checking…'
    );
  });

  it('falls back to the whole list for a Gateway with no cluster', () => {
    expect(classesForClusters(items, {}, 'complete').classesFor(gateway('x', 'y'))).toBe(items);
    expect(classesForClusters(items, {}, 'partial').classesFor(gateway('x', 'y'))).toBeNull();
  });
});
