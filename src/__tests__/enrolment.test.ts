import { describe, expect, it } from 'vitest';
import { AdvicePart, ambientAvailability, enrolmentAdvice } from '../lib/enrolment';
import { SidecarEnrolment } from '../lib/injectionParse';

const text = (parts: AdvicePart[] | null) => parts && parts.map(part => part.text).join('');
const mesh = (over: Partial<Parameters<typeof ambientAvailability>[0]> = {}) => ({
  ztunnel: {},
  cni: {},
  dataPlaneLoading: false,
  ztunnelUnknown: false,
  cniUnknown: false,
  ...over,
});
const enabled: SidecarEnrolment = {
  state: 'known',
  labels: ['istio-injection=enabled'],
  removeInjection: false,
};
const none: SidecarEnrolment = { state: 'known', labels: [], removeInjection: false };

describe('ambientAvailability', () => {
  it('needs both ztunnel and istio-cni', () => {
    expect(ambientAvailability(mesh())).toBe('yes');
    expect(ambientAvailability(mesh({ cni: null }))).toBe('no');
    expect(ambientAvailability(mesh({ ztunnel: null }))).toBe('no');
  });

  it('waits while the DaemonSets are read', () => {
    expect(ambientAvailability(mesh({ ztunnel: null, dataPlaneLoading: true }))).toBe('loading');
    // Both found is enough, whatever else is still being read.
    expect(ambientAvailability(mesh({ dataPlaneLoading: true }))).toBe('yes');
  });

  it('is unknown when what is missing could not be looked for', () => {
    expect(ambientAvailability(mesh({ ztunnel: null, ztunnelUnknown: true }))).toBe('unknown');
    expect(ambientAvailability(mesh({ cni: null, cniUnknown: true }))).toBe('unknown');
    // One confirmed missing settles it either way.
    expect(
      ambientAvailability(
        mesh({ ztunnel: null, ztunnelUnknown: true, cni: null, cniUnknown: false })
      )
    ).toBe('no');
  });
});

describe('enrolmentAdvice', () => {
  it('says nothing while either data plane is being read', () => {
    expect(enrolmentAdvice('loading', enabled)).toBeNull();
    expect(enrolmentAdvice('yes', { state: 'loading' })).toBeNull();
  });

  it('names both labels when both data planes are installed', () => {
    expect(text(enrolmentAdvice('yes', enabled))).toBe(
      'This namespace is not enrolled in the mesh. To enrol it, label it istio.io/dataplane-mode=ambient for ambient, or istio-injection=enabled for sidecars.'
    );
  });

  it('names only the installed data plane', () => {
    expect(text(enrolmentAdvice('no', enabled))).toBe(
      'This namespace is not enrolled in the mesh. To enrol it, label it istio-injection=enabled for sidecars.'
    );
    expect(text(enrolmentAdvice('yes', none))).toBe(
      'This namespace is not enrolled in the mesh. To enrol it, label it istio.io/dataplane-mode=ambient for ambient.'
    );
  });

  it('sets the labels in monospace', () => {
    const labels = (enrolmentAdvice('yes', enabled) ?? []).filter(part => part.mono);
    expect(labels.map(part => part.text)).toEqual([
      'istio.io/dataplane-mode=ambient',
      'istio-injection=enabled',
    ]);
  });

  it('lists several revisions, and says when istio-injection has to go', () => {
    const revisions: SidecarEnrolment = {
      state: 'known',
      labels: ['istio.io/rev=1-29', 'istio.io/rev=1-30'],
      removeInjection: true,
    };
    expect(text(enrolmentAdvice('yes', revisions))).toBe(
      'This namespace is not enrolled in the mesh. To enrol it, label it istio.io/dataplane-mode=ambient for ambient, or remove istio-injection and label it istio.io/rev=1-29 or istio.io/rev=1-30 for sidecars.'
    );
    expect(text(enrolmentAdvice('no', revisions))).toBe(
      'This namespace is not enrolled in the mesh. To enrol it, remove istio-injection and label it istio.io/rev=1-29 or istio.io/rev=1-30 for sidecars.'
    );
  });

  it('says when istio-injection alone keeps the namespace out', () => {
    const remove: SidecarEnrolment = { state: 'known', labels: [], removeInjection: true };
    expect(text(enrolmentAdvice('yes', remove))).toBe(
      'This namespace is not enrolled in the mesh. To enrol it, label it istio.io/dataplane-mode=ambient for ambient, or remove istio-injection for sidecars.'
    );
    expect(text(enrolmentAdvice('no', remove))).toBe(
      'This namespace is not enrolled in the mesh. To enrol it, remove istio-injection for sidecars.'
    );
  });

  it('says what could not be checked instead of leaving it out silently', () => {
    expect(text(enrolmentAdvice('unknown', { state: 'unverified' }))).toBe(
      'This namespace is not enrolled in the mesh. Whether ambient is installed could not be checked. Which label a sidecar injector would select could not be checked.'
    );
    expect(text(enrolmentAdvice('unknown', none))).toBe(
      'This namespace is not enrolled in the mesh. Whether ambient is installed could not be checked.'
    );
    expect(text(enrolmentAdvice('yes', { state: 'unverified' }))).toBe(
      'This namespace is not enrolled in the mesh. To enrol it, label it istio.io/dataplane-mode=ambient for ambient. Which label a sidecar injector would select could not be checked.'
    );
  });

  it('says when no data plane would take it', () => {
    expect(text(enrolmentAdvice('no', none))).toBe(
      'This namespace is not enrolled in the mesh. Neither ambient nor a sidecar injector with a running istiod was found.'
    );
  });
});
