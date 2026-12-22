import { describe, expect, it } from 'vitest';
import {
  ALL_BUG_IDS,
  BUG_CATALOG,
  CLIENT_EVENTS,
  FRESHNESS_THRESHOLDS,
  evaluateFreshness,
  haversineDistanceM,
  parseTopic,
} from '../src/index.js';

describe('evaluateFreshness', () => {
  const now = 1_000_000;

  it('returns unavailable when not available or missing receipt', () => {
    expect(evaluateFreshness({ now, viewerConnected: true, available: false, lastReceivedAt: now, kind: 'telemetry' })).toBe('unavailable');
    expect(evaluateFreshness({ now, viewerConnected: true, available: true, lastReceivedAt: null, kind: 'telemetry' })).toBe('unavailable');
    expect(evaluateFreshness({ now, viewerConnected: true, available: true, lastReceivedAt: null, kind: 'participant' })).toBe('unavailable');
  });

  it('returns disconnected when viewer or source is disconnected', () => {
    expect(evaluateFreshness({ now, viewerConnected: false, available: true, lastReceivedAt: now, kind: 'telemetry' })).toBe('disconnected');
    expect(
      evaluateFreshness({
        now,
        viewerConnected: true,
        available: true,
        sourceConnected: false,
        lastReceivedAt: now,
        kind: 'telemetry',
      }),
    ).toBe('disconnected');
  });

  it('evaluates telemetry across live, delayed (lag & gap), stale, and disconnected', () => {
    expect(evaluateFreshness({ now, viewerConnected: true, available: true, lastReceivedAt: now - 500, lastLagMs: 100, kind: 'telemetry' })).toBe('live');
    expect(
      evaluateFreshness({
        now,
        viewerConnected: true,
        available: true,
        lastReceivedAt: now - 200,
        lastLagMs: FRESHNESS_THRESHOLDS.TELEMETRY_DELAY_LAG_MS,
        kind: 'telemetry',
      }),
    ).toBe('delayed');
    expect(
      evaluateFreshness({
        now,
        viewerConnected: true,
        available: true,
        lastReceivedAt: now - FRESHNESS_THRESHOLDS.TELEMETRY_DELAY_GAP_MS,
        kind: 'telemetry',
      }),
    ).toBe('delayed');
    expect(
      evaluateFreshness({
        now,
        viewerConnected: true,
        available: true,
        lastReceivedAt: now - FRESHNESS_THRESHOLDS.TELEMETRY_STALE_MS,
        kind: 'telemetry',
      }),
    ).toBe('stale');
    expect(
      evaluateFreshness({
        now,
        viewerConnected: true,
        available: true,
        lastReceivedAt: now - FRESHNESS_THRESHOLDS.TELEMETRY_DISCONNECTED_MS,
        kind: 'telemetry',
      }),
    ).toBe('disconnected');
  });

  it('evaluates video across live, stutter/degrade delayed, freeze stale, reconnecting, and off', () => {
    expect(
      evaluateFreshness({
        now,
        viewerConnected: true,
        available: true,
        lastReceivedAt: now,
        kind: 'video',
        videoMetrics: { whepState: 'off', lastFramePaintedAt: null, fps: 0, width: 0 },
      }),
    ).toBe('unavailable');

    expect(
      evaluateFreshness({
        now,
        viewerConnected: true,
        available: true,
        lastReceivedAt: now,
        kind: 'video',
        videoMetrics: { whepState: 'reconnecting', lastFramePaintedAt: now - 500, fps: 25, width: 1280 },
      }),
    ).toBe('disconnected');

    expect(
      evaluateFreshness({
        now,
        viewerConnected: true,
        available: true,
        lastReceivedAt: now,
        kind: 'video',
        videoMetrics: { whepState: 'connecting', lastFramePaintedAt: null, fps: 0, width: 0 },
      }),
    ).toBe('delayed');

    expect(
      evaluateFreshness({
        now,
        viewerConnected: true,
        available: true,
        lastReceivedAt: now,
        kind: 'video',
        videoMetrics: { whepState: 'playing', lastFramePaintedAt: null, fps: 0, width: 0 },
      }),
    ).toBe('stale');

    expect(
      evaluateFreshness({
        now,
        viewerConnected: true,
        available: true,
        lastReceivedAt: now,
        kind: 'video',
        videoMetrics: { whepState: 'playing', lastFramePaintedAt: now - 200, fps: 25, width: 1280 },
      }),
    ).toBe('live');

    // 3 fps stutter -> delayed
    expect(
      evaluateFreshness({
        now,
        viewerConnected: true,
        available: true,
        lastReceivedAt: now,
        kind: 'video',
        videoMetrics: { whepState: 'playing', lastFramePaintedAt: now - 200, fps: 3, width: 1280 },
      }),
    ).toBe('delayed');

    // 320px degrade -> delayed
    expect(
      evaluateFreshness({
        now,
        viewerConnected: true,
        available: true,
        lastReceivedAt: now,
        kind: 'video',
        videoMetrics: { whepState: 'playing', lastFramePaintedAt: now - 200, fps: 25, width: 320 },
      }),
    ).toBe('delayed');

    // 2s frame freeze -> stale
    expect(
      evaluateFreshness({
        now,
        viewerConnected: true,
        available: true,
        lastReceivedAt: now,
        kind: 'video',
        videoMetrics: { whepState: 'playing', lastFramePaintedAt: now - 2000, fps: 0, width: 1280 },
      }),
    ).toBe('stale');

    // 13s frame freeze -> disconnected
    expect(
      evaluateFreshness({
        now,
        viewerConnected: true,
        available: true,
        lastReceivedAt: now,
        kind: 'video',
        videoMetrics: { whepState: 'playing', lastFramePaintedAt: now - 13000, fps: 0, width: 1280 },
      }),
    ).toBe('disconnected');
  });

  it('evaluates participant location freshness', () => {
    expect(evaluateFreshness({ now, viewerConnected: true, available: true, lastReceivedAt: now - 5000, kind: 'participant' })).toBe('live');
    expect(evaluateFreshness({ now, viewerConnected: true, available: true, lastReceivedAt: now - 20000, kind: 'participant' })).toBe('delayed');
    expect(evaluateFreshness({ now, viewerConnected: true, available: true, lastReceivedAt: now - 40000, kind: 'participant' })).toBe('stale');
  });
});

describe('protocol extensions', () => {
  it('parses dynamic custom telemetry topics', () => {
    expect(parseTopic('flytbase/drone-1/telemetry/gas_sensor')).toEqual({
      orgId: 'flytbase',
      deviceId: 'drone-1',
      attribute: 'gas_sensor',
    });
    expect(parseTopic('flytbase/drone-1/telemetry/')).toBeNull();
    expect(CLIENT_EVENTS.SUBSCRIBE_DEVICE).toBe('SubscribeDevice');
    expect(CLIENT_EVENTS.DEVICE_TELEMETRY).toBe('DeviceTelemetry');
  });

  it('computes haversine distance and ships all 11 catalogued bugs', () => {
    const d = haversineDistanceM({ latitude: 18.5613, longitude: 73.6944 }, { latitude: 18.5623, longitude: 73.6944 });
    expect(d).toBeGreaterThan(105);
    expect(d).toBeLessThan(120);
    expect(ALL_BUG_IDS).toHaveLength(11);
    expect(BUG_CATALOG.map((b) => b.id)).toEqual(ALL_BUG_IDS);
  });
});
