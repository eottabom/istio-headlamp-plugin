/**
 * What to tell a namespace that is not in the mesh: the labels the installed
 * data planes honour, and nothing until it is known which those are.
 * Pure: no React or Headlamp.
 */
import type { SidecarEnrolment } from './injectionParse';
import { DATAPLANE_MODE, SIDECAR_INJECTION } from './labels';

export type AmbientAvailability = 'yes' | 'no' | 'unknown' | 'loading';

/**
 * Whether ambient is installed: ztunnel and istio-cni both found. One of them
 * confirmed missing settles it; one that could not be looked for leaves it unknown.
 */
export function ambientAvailability(mesh: {
  ztunnel: unknown;
  cni: unknown;
  dataPlaneLoading: boolean;
  ztunnelUnknown: boolean;
  cniUnknown: boolean;
}): AmbientAvailability {
  if (mesh.ztunnel && mesh.cni) return 'yes';
  if (mesh.dataPlaneLoading) return 'loading';
  if ((!mesh.ztunnel && !mesh.ztunnelUnknown) || (!mesh.cni && !mesh.cniUnknown)) return 'no';
  return 'unknown';
}

/** A run of text, set in monospace when it is a label. */
export interface AdvicePart {
  text: string;
  mono?: boolean;
}

/**
 * The advice for a namespace out of the mesh, as text parts, or `null` while
 * either data plane is still being read, so no advice shows that is about to change.
 */
export function enrolmentAdvice(
  ambient: AmbientAvailability,
  sidecar: SidecarEnrolment
): AdvicePart[] | null {
  if (ambient === 'loading' || sidecar.state === 'loading') return null;
  const parts: AdvicePart[] = [{ text: 'This namespace is not enrolled in the mesh.' }];
  const options: { labels: string[]; plane: string; removeInjection?: boolean }[] = [];
  if (ambient === 'yes') options.push({ labels: [`${DATAPLANE_MODE}=ambient`], plane: 'ambient' });
  if (sidecar.state === 'known' && (sidecar.labels.length > 0 || sidecar.removeInjection)) {
    options.push({
      labels: sidecar.labels,
      plane: 'sidecars',
      removeInjection: sidecar.removeInjection,
    });
  }

  options.forEach((option, i) => {
    parts.push({ text: i === 0 ? ' To enrol it, ' : ', or ' });
    if (option.removeInjection) {
      parts.push({ text: 'remove ' }, { text: SIDECAR_INJECTION, mono: true });
      if (option.labels.length > 0) parts.push({ text: ' and ' });
    }
    // A second option reads on from the first's verb.
    if (option.labels.length > 0 && (i === 0 || option.removeInjection)) {
      parts.push({ text: 'label it ' });
    }
    option.labels.forEach((label, j) => {
      if (j > 0) parts.push({ text: ' or ' });
      parts.push({ text: label, mono: true });
    });
    parts.push({ text: ` for ${option.plane}` });
  });
  if (options.length > 0) parts.push({ text: '.' });

  if (ambient === 'unknown') {
    parts.push({ text: ' Whether ambient is installed could not be checked.' });
  }
  if (sidecar.state === 'unverified') {
    parts.push({ text: ' Which label a sidecar injector would select could not be checked.' });
  }
  if (options.length === 0 && ambient === 'no' && sidecar.state === 'known') {
    parts.push({
      text: ' Neither ambient nor a sidecar injector with a running istiod was found.',
    });
  }
  return parts;
}
