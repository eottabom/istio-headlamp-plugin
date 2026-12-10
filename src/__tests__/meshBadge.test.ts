/**
 * The Mesh badge as Headlamp draws it: the label and the warning colour come
 * from meshBadgeText, and this checks the chip really uses them.
 */
import { render, screen } from '@testing-library/react';
import { createElement } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { MeshBadge } from '../components/common/Badges';

// Headlamp's library reads browser settings on import; the badge needs none of it.
vi.mock('@kinvolk/headlamp-plugin/lib', () => ({ Router: { createRouteURL: () => '/' } }));
vi.mock('../resources/base', () => ({ IstioObject: class {} }));
vi.mock('../components/common/SpecSection', () => ({ LabelPairs: () => null }));
import { MeshState } from '../lib/mesh';

const chip = (state: MeshState) => {
  const { container } = render(createElement(MeshBadge, { state }));
  return container.querySelector('.MuiChip-root') as HTMLElement;
};

describe('MeshBadge', () => {
  it('shows a pending pod as a warning "Ambient pending"', () => {
    const el = chip({ mode: 'out-of-mesh', reason: 'r', note: 'ambient-pending' });
    expect(screen.getByText('Ambient pending')).toBeTruthy();
    expect(el.className).toContain('MuiChip-colorWarning');
  });

  it('warns for a pod not captured, and not for a captured one', () => {
    expect(chip({ mode: 'out-of-mesh', reason: 'r', note: 'not-captured' }).className).toContain(
      'MuiChip-colorWarning'
    );
    expect(chip({ mode: 'ambient', reason: 'r' }).className).not.toContain('MuiChip-colorWarning');
  });

  it('shows a pod starting or finished in a plain colour', () => {
    for (const [state, label] of [
      [{ mode: 'unknown', reason: 'r', note: 'not-started' }, 'Not started'],
      [{ mode: 'out-of-mesh', reason: 'r', note: 'finished' }, 'Finished'],
    ] as const) {
      const el = chip(state as MeshState);
      expect(el.textContent).toBe(label);
      expect(el.className).toContain('MuiChip-colorDefault');
    }
  });
});
