import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, renderHook, screen } from '@testing-library/react';
import { createRef } from 'react';
import { evaluateFreshness, type FreshnessState } from '@cockpit/protocol';
import { FreshnessPill } from '../components/FreshnessPill';
import { useVideoHealth } from '../hooks/useVideoHealth';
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

describe('useVideoHealth lifecycle with fake timers', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-22T12:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function makeMockVideo(initial: { width: number; height: number; totalFrames: number }) {
    const state = { ...initial };
    const el = document.createElement('video');
    Object.defineProperty(el, 'videoWidth', { get: () => state.width, configurable: true });
    Object.defineProperty(el, 'videoHeight', { get: () => state.height, configurable: true });
    Object.defineProperty(el, 'getVideoPlaybackQuality', {
      value: () => ({ totalVideoFrames: state.totalFrames, droppedVideoFrames: 0 }),
      configurable: true,
    });
    const ref = createRef<HTMLVideoElement>();
    (ref as { current: HTMLVideoElement | null }).current = el;
    return { ref, state };
  }

  it('tracks live frame progression, freeze staleness, stutter, and degrade', () => {
    const { ref, state } = makeMockVideo({ width: 1280, height: 720, totalFrames: 10 });
    const { result } = renderHook(() => useVideoHealth(ref, true, 'playing', true, false, 'stream-1'));

    // Seed baseline tick
    act(() => {
      vi.advanceTimersByTime(500);
    });

    // Advance healthy ~16 fps
    act(() => {
      state.totalFrames += 8;
      vi.advanceTimersByTime(500);
    });
    act(() => {
      state.totalFrames += 8;
      vi.advanceTimersByTime(500);
    });
    expect(result.current.freshness).toBe('live');

    // Freeze frames for >= 2s -> stale
    act(() => {
      vi.advanceTimersByTime(2500);
    });
    expect(result.current.freshness).toBe('stale');

    // Stutter ~3 fps -> delayed
    act(() => {
      state.totalFrames += 2;
      vi.advanceTimersByTime(500);
    });
    act(() => {
      state.totalFrames += 1;
      vi.advanceTimersByTime(500);
    });
    act(() => {
      state.totalFrames += 1;
      vi.advanceTimersByTime(500);
    });
    expect(result.current.freshness).toBe('delayed');

    // Degraded resolution 320x180 at high fps -> delayed
    state.width = 320;
    state.height = 180;
    act(() => {
      state.totalFrames += 15;
      vi.advanceTimersByTime(500);
    });
    expect(result.current.freshness).toBe('delayed');
  });

  it('resets baseline when frame counter drops (500 -> 1) on stream switch', () => {
    const { ref, state } = makeMockVideo({ width: 1280, height: 720, totalFrames: 500 });
    const { result } = renderHook(() => useVideoHealth(ref, true, 'playing', true, false, 'stream-a'));

    act(() => {
      vi.advanceTimersByTime(500);
    });
    // Simulate counter reset to 1 then progressing
    act(() => {
      state.totalFrames = 1;
      vi.advanceTimersByTime(500);
    });
    act(() => {
      state.totalFrames = 12;
      vi.advanceTimersByTime(500);
    });
    expect(result.current.freshness).toBe('live');
  });

  it('bypasses honesty checks when BUG-L2-FROZEN-LOOKS-LIVE flag is active', () => {
    const { ref } = makeMockVideo({ width: 1280, height: 720, totalFrames: 10 });
    const { result } = renderHook(() => useVideoHealth(ref, true, 'playing', true, true, 'stream-bug'));

    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(result.current.freshness).toBe('live');
  });

  it('subtracts droppedVideoFrames so 100%-dropped streams transition to stale instead of live', () => {
    let total = 20;
    let dropped = 0;
    const videoEl = {
      videoWidth: 1280,
      videoHeight: 720,
      currentTime: 1,
      getVideoPlaybackQuality: () => ({ totalVideoFrames: total, droppedVideoFrames: dropped, corruptedVideoFrames: 0 }),
    } as unknown as HTMLVideoElement;
    const ref = { current: videoEl };
    const { result } = renderHook(() => useVideoHealth(ref, true, 'playing', true, false, 'stream-dropped'));

    // Healthy start
    act(() => {
      vi.advanceTimersByTime(500);
    });
    act(() => {
      total += 10;
      vi.advanceTimersByTime(500);
    });
    expect(result.current.freshness).toBe('live');

    // Every subsequent frame is dropped -> effectiveFrames stops advancing -> stale
    for (let i = 0; i < 6; i++) {
      act(() => {
        total += 10;
        dropped += 10;
        vi.advanceTimersByTime(500);
      });
    }
    expect(result.current.freshness).toBe('stale');
  });
});
