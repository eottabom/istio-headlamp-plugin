import { describe, expect, it } from 'vitest';
import {
  appliesToScope,
  labelSelector,
  MeshRoot,
  meshRoot,
  rootUnconfirmedNote,
} from '../lib/policyScope';

const ROOT: MeshRoot = { state: 'known', namespace: 'istio-system' };
const app = { app: 'reviews' };

const scope = (
  kind: string,
  namespace: string,
  attachment: 'targetRef' | 'selector' | 'namespace',
  root: MeshRoot = ROOT
) =>
  appliesToScope({
    kind,
    namespace,
    attachment,
    labels: attachment === 'selector' ? app : undefined,
    root,
  });

describe('meshRoot', () => {
  it('is known once verified, also with no mesh ConfigMap at all', () => {
    expect(meshRoot({ loading: false, rootVerified: true, rootNamespace: 'istio-system' })).toEqual(
      ROOT
    );
  });

  it('tells loading apart from unreadable', () => {
    expect(meshRoot({ loading: true, rootVerified: false, rootNamespace: 'istio-system' })).toEqual(
      { state: 'loading' }
    );
    expect(
      meshRoot({ loading: false, rootVerified: false, rootNamespace: 'istio-system' })
    ).toEqual({ state: 'unknown' });
  });

  it('keeps the roots the istiods may take, once loaded', () => {
    const open = { rootVerified: false, rootNamespace: 'istio-system', rootCandidates: ['a', 'b'] };
    expect(meshRoot({ ...open, loading: false })).toEqual({
      state: 'unknown',
      candidates: ['a', 'b'],
    });
    expect(meshRoot({ ...open, loading: true })).toEqual({ state: 'loading' });
  });
});

describe('rootUnconfirmedNote', () => {
  // A root some istiods take is known; only which proxies it reaches differs.
  it('says the scope differs by istiod in a root some of them take', () => {
    const open: MeshRoot = { state: 'unknown', candidates: ['istio-system', 'ops-root'] };
    expect(rootUnconfirmedNote(open, 'ops-root')).toBe(
      'Scope differs by istiod: some take this namespace as the mesh root, and others do not.'
    );
  });

  it('says the namespace may be the root while the roots are not known', () => {
    for (const ns of ['ops-root', undefined]) {
      expect(rootUnconfirmedNote({ state: 'unknown' }, ns)).toBe(
        'Scope unconfirmed: the mesh root namespace could not be confirmed, and this namespace may be it.'
      );
    }
  });
});

describe('appliesToScope', () => {
  it('leaves a targetRef to the refs, whatever the root', () => {
    expect(scope('AuthorizationPolicy', 'istio-system', 'targetRef', { state: 'loading' })).toEqual(
      { type: 'targetRef' }
    );
  });

  it('waits for the root instead of calling it unreadable', () => {
    expect(scope('AuthorizationPolicy', 'shop', 'namespace', { state: 'loading' })).toEqual({
      type: 'pending',
    });
  });

  // Measured on Istio 1.30.1 from istio-system against a sidecar in legacy:
  // AuthorizationPolicy, RequestAuthentication and EnvoyFilter reached it.
  it.each([
    'AuthorizationPolicy',
    'RequestAuthentication',
    'EnvoyFilter',
    'WasmPlugin',
    'TrafficExtension',
  ])('reads a root %s selector as matching every namespace', kind => {
    expect(scope(kind, 'istio-system', 'selector')).toEqual({ type: 'mesh-selector', labels: app });
  });

  // Measured: none of these reached the legacy Pod, while a copy in legacy did.
  it('ignores a PeerAuthentication selector in the root', () => {
    expect(scope('PeerAuthentication', 'istio-system', 'selector')).toEqual({
      type: 'ignored',
      labels: app,
    });
  });

  it.each(['Telemetry', 'Sidecar'])('keeps a root %s selector to the root namespace', kind => {
    expect(scope(kind, 'istio-system', 'selector')).toEqual({
      type: 'selector',
      namespace: 'istio-system',
      labels: app,
      rootUnconfirmed: false,
    });
  });

  it('marks a root ProxyConfig selector as depending on the Istio version', () => {
    expect(scope('ProxyConfig', 'istio-system', 'selector')).toEqual({
      type: 'version-dependent',
      labels: app,
    });
  });

  it.each([
    'AuthorizationPolicy',
    'PeerAuthentication',
    'RequestAuthentication',
    'Telemetry',
    'EnvoyFilter',
    'WasmPlugin',
    'TrafficExtension',
    'ProxyConfig',
  ])('reads a selectorless %s in the root as mesh-wide', kind => {
    expect(scope(kind, 'istio-system', 'namespace')).toEqual({ type: 'mesh' });
  });

  it('reads a selectorless root Sidecar as the default for other namespaces', () => {
    expect(scope('Sidecar', 'istio-system', 'namespace')).toEqual({ type: 'sidecar-default' });
  });

  it('follows a custom root rather than istio-system', () => {
    const custom: MeshRoot = { state: 'known', namespace: 'mesh-root' };
    expect(scope('AuthorizationPolicy', 'istio-system', 'namespace', custom)).toEqual({
      type: 'namespace',
      namespace: 'istio-system',
      rootUnconfirmed: false,
    });
    expect(scope('AuthorizationPolicy', 'mesh-root', 'namespace', custom)).toEqual({
      type: 'mesh',
    });
  });

  // The labels stay on the page; only the scope is said to be open.
  it('keeps the namespace scope and its labels while the root is unknown', () => {
    expect(scope('AuthorizationPolicy', 'shop', 'selector', { state: 'unknown' })).toEqual({
      type: 'selector',
      namespace: 'shop',
      labels: app,
      rootUnconfirmed: true,
    });
    expect(scope('AuthorizationPolicy', 'shop', 'namespace', { state: 'unknown' })).toEqual({
      type: 'namespace',
      namespace: 'shop',
      rootUnconfirmed: true,
    });
  });

  // Every root an istiod may take is known, and shop is none of them.
  it('keeps the namespace scope as a fact outside every root an istiod may take', () => {
    const open: MeshRoot = { state: 'unknown', candidates: ['istio-system', 'ops-root'] };
    expect(scope('AuthorizationPolicy', 'shop', 'selector', open)).toEqual({
      type: 'selector',
      namespace: 'shop',
      labels: app,
      rootUnconfirmed: false,
    });
    expect(scope('AuthorizationPolicy', 'ops-root', 'namespace', open)).toEqual({
      type: 'namespace',
      namespace: 'ops-root',
      rootUnconfirmed: true,
    });
  });

  it('does not depend on the root for kinds the root does not change', () => {
    expect(scope('DestinationRule', 'istio-system', 'namespace', { state: 'loading' })).toEqual({
      type: 'namespace',
      namespace: 'istio-system',
      rootUnconfirmed: false,
    });
  });
});

describe('labelSelector', () => {
  it('joins matchLabels as a Kubernetes label selector', () => {
    expect(labelSelector({ app: 'reviews', version: 'v1' })).toBe('app=reviews,version=v1');
    expect(labelSelector(undefined)).toBe('');
  });
});
