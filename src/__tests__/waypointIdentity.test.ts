import { describe, expect, it } from 'vitest';
import { L7Subject } from '../lib/l7decision';
import { policyLabel } from '../lib/l7label';
import {
  behindWaypoint,
  identityMatches,
  identityUnread,
  identityVerdict,
  waypointServiceAccount,
} from '../lib/waypointIdentity';

const policy = (rules: unknown[], action = 'ALLOW', over: Partial<L7Subject> = {}): L7Subject => ({
  metadata: { namespace: 'shop' },
  spec: { action, rules } as any,
  targetRefs: [],
  attachmentKind: 'namespace',
  l7Requirements: [],
  selectorLabels: {},
  ...over,
});

const from = (source: Record<string, string[]>) => ({ from: [{ source }] });
const PRODUCTPAGE = 'cluster.local/ns/shop/sa/productpage';
const WAYPOINT = 'cluster.local/ns/shop/sa/waypoint';

const waypoint = {
  metadata: { name: 'waypoint', namespace: 'shop', generation: 1 },
  jsonData: {
    spec: {
      gatewayClassName: 'istio-waypoint',
      listeners: [{ port: 15008, protocol: 'HBONE' }],
    },
    status: {
      addresses: [{ value: '10.0.0.1' }],
      conditions: [{ type: 'Programmed', status: 'True', observedGeneration: 1 }],
    },
  },
};

const inputs = (namespaceLabels: Record<string, string> = {}, serviceLabels = {}) => ({
  pods: [
    {
      metadata: {
        namespace: 'shop',
        labels: { app: 'reviews' },
        annotations: { 'ambient.istio.io/redirection': 'enabled' },
      },
      jsonData: { spec: { containers: [{ name: 'app' }] }, status: { phase: 'Running' } },
    },
  ],
  services: [
    {
      metadata: { name: 'reviews', namespace: 'shop', labels: serviceLabels },
      jsonData: { spec: { selector: { app: 'reviews' } } },
    },
  ],
  namespaces: [
    {
      metadata: {
        name: 'shop',
        labels: {
          'istio.io/dataplane-mode': 'ambient',
          'istio.io/use-waypoint': 'waypoint',
          ...namespaceLabels,
        },
      },
    },
  ],
  waypoints: [waypoint],
  gatewayClasses: [{ metadata: { name: 'istio-waypoint' } }],
});

const names = (p: L7Subject, i = inputs()) => behindWaypoint(p, i).waypoints.map(w => w.name);

describe('behindWaypoint', () => {
  it.each([
    ['principals', PRODUCTPAGE],
    ['notPrincipals', PRODUCTPAGE],
    ['namespaces', 'shop'],
    ['notNamespaces', 'shop'],
    ['serviceAccounts', 'shop/productpage'],
  ])('flags an ALLOW or DENY on %s', (field, value) => {
    for (const action of ['ALLOW', 'DENY']) {
      expect(names(policy([from({ [field]: [value] })], action))).toEqual(['waypoint']);
    }
  });

  it('flags the source conditions', () => {
    const rules = [{ when: [{ key: 'source.principal', values: [PRODUCTPAGE] }] }];
    expect(behindWaypoint(policy(rules), inputs()).fields).toEqual([
      'rules[0].when[0] (source.principal)',
    ]);
    expect(identityMatches([{ when: [{ key: 'source.namespace', notValues: ['a'] }] }])).toEqual([
      expect.objectContaining({ kind: 'namespaces', negated: true }),
    ]);
  });

  it('is quiet about rules that match on no identity', () => {
    expect(names(policy([from({ ipBlocks: ['10.0.0.0/8'] })]))).toEqual([]);
    expect(names(policy([{ to: [{ operation: { ports: ['8080'] } }] }]))).toEqual([]);
  });

  it('is quiet where the policy does not reach ztunnel as L4', () => {
    const rules = [from({ principals: [PRODUCTPAGE] })];
    expect(names(policy(rules, 'ALLOW', { attachmentKind: 'targetRef' }))).toEqual([]);
    expect(names(policy(rules, 'ALLOW', { l7Requirements: ['x'] }))).toEqual([]);
    expect(names(policy(rules, 'AUDIT'))).toEqual([]);
  });

  it('accepts an ALLOW that names the waypoint, or any identity', () => {
    for (const value of [WAYPOINT, '*']) {
      expect(names(policy([from({ principals: [PRODUCTPAGE, value] })]))).toEqual([]);
    }
    expect(names(policy([from({ serviceAccounts: ['waypoint'] })]))).toEqual([]);
  });

  it('accepts a DENY that excepts the waypoint or means it, not one on another client', () => {
    expect(names(policy([from({ notPrincipals: [WAYPOINT] })], 'DENY'))).toEqual([]);
    expect(names(policy([from({ principals: [WAYPOINT] })], 'DENY'))).toEqual([]);
    expect(names(policy([from({ principals: [PRODUCTPAGE, WAYPOINT] })], 'DENY'))).toEqual([
      'waypoint',
    ]);
  });

  it('needs a Service of a selected ambient Pod to use the waypoint', () => {
    const p = policy([from({ principals: [PRODUCTPAGE] })]);
    expect(names(p, inputs({}, { 'istio.io/use-waypoint': 'none' }))).toEqual([]);
    expect(names(p, inputs({ 'istio.io/use-waypoint': 'gone' }))).toEqual([]);
    expect(names(p, { ...inputs(), services: [] })).toEqual([]);
    expect(
      names(
        policy([from({ principals: [PRODUCTPAGE] })], 'ALLOW', {
          attachmentKind: 'selector',
          selectorLabels: { app: 'other' },
        })
      )
    ).toEqual([]);
  });
});

describe('what the waypoint identity gets', () => {
  const effect = (rules: unknown[], action = 'ALLOW') =>
    behindWaypoint(policy(rules, action), inputs()).effect;
  const other = { principals: [PRODUCTPAGE] };

  it.each([
    ['ALLOW', { namespaces: ['shop'] }, 'yes'],
    ['ALLOW', other, 'no'],
    ['ALLOW', { principals: ['cluster.local/ns/shop/*'] }, 'yes'],
    ['DENY', { notPrincipals: [PRODUCTPAGE] }, 'yes'],
    ['DENY', { notNamespaces: ['frontend'] }, 'yes'],
    ['DENY', other, 'no'],
    ['DENY', { principals: [PRODUCTPAGE], ipBlocks: ['10.0.0.1'] }, 'no'],
    ['DENY', { namespaces: ['shop'], ipBlocks: ['10.0.0.1'] }, 'maybe'],
  ])('%s from %j matches it: %s', (action, source, expected) => {
    expect(effect([from(source as Record<string, string[]>)], action)).toBe(expected);
  });

  it('depends on more than identity where the rule restricts the operation', () => {
    const rule = { ...from({ namespaces: ['shop'] }), to: [{ operation: { ports: ['80'] } }] };
    expect(effect([rule])).toBe('maybe');
  });

  it('is not let in by a name that cannot match, or only for some operations', () => {
    expect(names(policy([from({ principals: [WAYPOINT], namespaces: ['frontend'] })]))).toEqual([
      'waypoint',
    ]);
    const port = (source: Record<string, string[]>, p: string) => ({
      ...from(source),
      to: [{ operation: { ports: [p] } }],
    });
    const rules = [port(other, '8080'), port({ principals: [WAYPOINT] }, '9090')];
    expect(names(policy(rules))).toEqual(['waypoint']);
    expect(names(policy([port({ principals: [WAYPOINT] }, '9090')]))).toEqual([]);
  });
});

describe('a Gateway that may be a waypoint', () => {
  const p = policy([from({ principals: [PRODUCTPAGE] })]);

  it('leaves the verdict open rather than saying there is none', () => {
    const found = behindWaypoint(p, { ...inputs(), waypoints: [], undecided: [waypoint] });
    expect(found).toMatchObject({ waypoints: [], unconfirmed: true });
  });
});

describe('several waypoints', () => {
  it('names each, and goes by more than identity where they differ', () => {
    const base = inputs();
    const other = { ...waypoint, metadata: { ...waypoint.metadata, name: 'other' } };
    const both = {
      ...base,
      services: [
        ...base.services,
        {
          metadata: {
            name: 'reviews-v2',
            namespace: 'shop',
            labels: { 'istio.io/use-waypoint': 'other' },
          },
          jsonData: { spec: { selector: { app: 'reviews' } } },
        },
      ],
      waypoints: [waypoint, other],
    };
    const found = behindWaypoint(policy([from({ notPrincipals: ['*/sa/other'] })], 'DENY'), both);
    expect(found.waypoints.map(w => w.name)).toEqual(['waypoint']);
    const two = behindWaypoint(policy([from({ notNamespaces: ['frontend'] })]), both);
    expect(two.waypoints.map(w => w.name)).toEqual(['waypoint', 'other']);
    const split = behindWaypoint(policy([from({ principals: ['*aypoint'] })]), both);
    expect(split.effect).toBe('maybe');
  });
});

describe('identityUnread', () => {
  const full = {
    gatewaysComplete: true,
    noGateway: false,
    listsComplete: true,
    namespacesComplete: true,
    ownNamespaceRead: true,
    meshWide: false,
    maybeRoot: false,
  };

  it.each([
    [{}, false],
    [{ gatewaysComplete: false }, true],
    [{ noGateway: true, listsComplete: false, maybeRoot: true }, false],
    [{ listsComplete: false }, true],
    [{ maybeRoot: true }, true],
    [{ namespacesComplete: false }, false],
    [{ namespacesComplete: false, meshWide: true }, true],
    [{ namespacesComplete: false, ownNamespaceRead: false }, true],
  ])('%j: %s', (change, expected) => {
    expect(identityUnread({ ...full, ...change })).toBe(expected);
  });
});

describe('identityVerdict', () => {
  const rules = [from({ principals: [PRODUCTPAGE] })];
  const p = policy(rules);
  const nothing = behindWaypoint(p, { ...inputs(), services: [] });
  const l4 = { state: 'l4' as const, requirements: [] as [] };

  it('says none only from a full read', () => {
    const read = { loading: false, unread: false };
    expect(identityVerdict(p, nothing, read).state).toBe('none');
    expect(identityVerdict(p, nothing, { ...read, unread: true }).state).toBe('unchecked');
    expect(identityVerdict(p, nothing, { ...read, loading: true }).state).toBe('checking');
    const stale = { ...waypoint, metadata: { ...waypoint.metadata, generation: 2 } };
    const unsure = behindWaypoint(p, { ...inputs(), waypoints: [stale] });
    expect(identityVerdict(p, unsure, read).state).toBe('unchecked');
  });

  it('labels the chip for each state', () => {
    const label = (state: 'none' | 'checking') => policyLabel(l4, { state }).label;
    expect(label('none')).toBe('L4 — no L7 attributes');
    expect(label('checking')).toBe('L4 — checking for a waypoint');
    const behind = identityVerdict(p, behindWaypoint(p, inputs()), {
      loading: false,
      unread: true,
    });
    expect(policyLabel(l4, behind).color).toBe('warning');
  });
});

describe('waypointServiceAccount', () => {
  it('follows istiod: annotation, the name, or the name and class', () => {
    const of = (className: string) => ({
      metadata: { name: 'w' },
      jsonData: { spec: { gatewayClassName: className } },
    });
    const classes = [
      {
        metadata: { name: 'mine' },
        jsonData: { spec: { controllerName: 'istio.io/mesh-controller' } },
      },
    ];
    expect(waypointServiceAccount(waypoint)).toBe('waypoint');
    expect(waypointServiceAccount(of('mine'), classes)).toBe('w');
    expect(waypointServiceAccount(of('istio'))).toBe('w-istio');
    expect(
      waypointServiceAccount({
        metadata: { name: 'w', annotations: { 'gateway.istio.io/service-account': 'sa' } },
      })
    ).toBe('sa');
  });
});
