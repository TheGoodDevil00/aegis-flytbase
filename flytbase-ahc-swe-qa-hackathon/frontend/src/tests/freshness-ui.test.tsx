import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { evaluateFreshness, type FreshnessState } from '@cockpit/protocol';
import { FreshnessPill } from '../components/FreshnessPill';
import { formatFreshnessDetail } from '../utils/freshness';

describe('FreshnessPill and 5-state rendering', () => {
  const states: Array<{ state: FreshnessState; label: string }> = [
    { state: 'live', label: 'Live' },
    { state: 'delayed', label: 'Delayed' },
    { state: 'stale', label: 'Stale' },
    { state: 'disconnected', label: 'Disconnected' },
    { state: 'unavailable', label: 'Unavailable' },
  ];

  it('renders all 5 semantic states with tabular freshness detail', () => {
    for (const s of states) {
      const { unmount } = render(<FreshnessPill state={s.state} detail="2s" testId="pill" />);
      const el = screen.getByTestId('pill');
      expect(el.getAttribute('data-freshness')).toBe(s.state);
      expect(el.textContent).toContain(s.label);
      expect(el.textContent).toContain('2s');
      unmount();
    }
  });

  it('formats lag detail for delayed telemetry and honors video freeze staleness', () => {
    const now = 50_000;
    expect(formatFreshnessDetail('delayed', now - 1000, now, 2200)).toBe('+2.2s');
    expect(
      evaluateFreshness({
        now,
        viewerConnected: true,
        available: true,
        lastReceivedAt: now - 3000,
        kind: 'video',
        videoMetrics: { whepState: 'playing', lastFramePaintedAt: now - 3000, fps: 0, width: 1280 },
      }),
    ).toBe('stale');
  });
});
