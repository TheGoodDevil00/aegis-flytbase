import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { BugId } from '@cockpit/protocol';
import { DroneInspectorPanel } from '../components/DroneInspectorPanel';
import { useDeviceSubscriptions } from '../hooks/useDeviceSubscriptions';
import { socketClient } from '../socket/socket-client';
import { useTelemetryStore } from '../store/telemetry.store';
import { TESTIDS } from '../testids';

describe('DroneInspectorPanel dynamic schema-agnostic telemetry', () => {
  beforeEach(() => {
    useTelemetryStore.getState().reset();
    vi.restoreAllMocks();
  });

  it('renders arbitrary unseen telemetry attributes and missing standard fields cleanly', () => {
    const now = Date.now();
    const store = useTelemetryStore.getState();
    store.setDevices([{ id: 'drone-1', type: 'drone', name: 'Drone 1', dockId: 'dock-1' }]);
    store.applyWildcardEnvelope({
      topic: 'flytbase/drone-1/telemetry/gas_sensor',
      orgId: 'flytbase',
      deviceId: 'drone-1',
      attribute: 'gas_sensor',
      payload: { h2s_ppm: 14.2, sensor_mode: 'infrared', timestamp: now },
      serverTimestamp: now,
    });

    render(<DroneInspectorPanel now={now} viewerConnected allowedDroneIds={['drone-1']} />);
    expect(screen.getByTestId(TESTIDS.telemetryBattery).textContent).toBe('Unavailable');
    const dyn = screen.getByTestId(TESTIDS.dynamicTelemetrySection);
    expect(dyn.textContent).toContain('Gas Sensor');
    expect(dyn.textContent).toContain('14.2');
    expect(dyn.textContent).toContain('infrared');
  });

  it('drops out-of-order older packets when stale closure bug is inactive', () => {
    const now = Date.now();
    const store = useTelemetryStore.getState();
    store.setDevices([{ id: 'drone-1', type: 'drone', name: 'Drone 1', dockId: 'dock-1' }]);
    store.applyWildcardEnvelope({
      topic: 'flytbase/drone-1/telemetry/global_position',
      orgId: 'flytbase',
      deviceId: 'drone-1',
      attribute: 'global_position',
      payload: {
        position: { latitude: 18.56, longitude: 73.69, height: 35, elevation: 585, gps_satellites: 18 },
        speed: { horizontal: 5, vertical: 0 },
        home_position: { latitude: 18.56, longitude: 73.69, distance: 10 },
        timestamp: now,
      },
      serverTimestamp: now,
    });
    store.applyWildcardEnvelope({
      topic: 'flytbase/drone-1/telemetry/global_position',
      orgId: 'flytbase',
      deviceId: 'drone-1',
      attribute: 'global_position',
      payload: {
        position: { latitude: 18.56, longitude: 73.69, height: 5, elevation: 555, gps_satellites: 18 },
        speed: { horizontal: 0, vertical: 0 },
        home_position: { latitude: 18.56, longitude: 73.69, distance: 0 },
        timestamp: now - 3000,
      },
      serverTimestamp: now,
    });
    expect(useTelemetryStore.getState().data['drone-1']?.global_position?.position.height).toBe(35);
  });

  it('retains previous drone flight telemetry under BUG-L2-TELEM-STALE-CLOSURE despite standby tick and clears on reset()', () => {
    const now = Date.now();
    const bugFlags = new Set<BugId>(['BUG-L2-TELEM-STALE-CLOSURE']);
    const store = useTelemetryStore.getState();
    store.setDevices([
      { id: 'drone-1', type: 'drone', name: 'Drone 1', dockId: 'dock-1' },
      { id: 'drone-2', type: 'drone', name: 'Drone 2', dockId: 'dock-2' },
    ]);
    store.applyPayload(
      'drone-1',
      'global_position',
      {
        position: { latitude: 18.56, longitude: 73.69, height: 28, elevation: 578, gps_satellites: 18 },
        speed: { horizontal: 8, vertical: 0 },
        home_position: { latitude: 18.56, longitude: 73.69, distance: 40 },
        timestamp: now,
      },
      bugFlags,
    );
    store.applyPayload(
      'drone-2',
      'global_position',
      {
        position: { latitude: 18.56, longitude: 73.695, height: 0, elevation: 550, gps_satellites: 18 },
        speed: { horizontal: 0, vertical: 0 },
        home_position: { latitude: 18.56, longitude: 73.695, distance: 0 },
        timestamp: now,
      },
      bugFlags,
    );

    store.select('drone-2', bugFlags);
    // Subsequent standby update for drone-2 must NOT self-heal while mutant is active
    store.applyPayload(
      'drone-2',
      'global_position',
      {
        position: { latitude: 18.56, longitude: 73.695, height: 0, elevation: 550, gps_satellites: 18 },
        speed: { horizontal: 0, vertical: 0 },
        home_position: { latitude: 18.56, longitude: 73.695, distance: 0 },
        timestamp: now + 500,
      },
      bugFlags,
    );

    expect(useTelemetryStore.getState().data['drone-2']?.global_position?.position.height).toBe(28);

    // reset() must clear staleClosureHeldIds so fresh state starts clean
    useTelemetryStore.getState().reset();
    useTelemetryStore.getState().applyPayload(
      'drone-2',
      'global_position',
      {
        position: { latitude: 18.56, longitude: 73.695, height: 0, elevation: 550, gps_satellites: 18 },
        speed: { horizontal: 0, vertical: 0 },
        home_position: { latitude: 18.56, longitude: 73.695, distance: 0 },
        timestamp: now + 1000,
      },
      bugFlags,
    );
    expect(useTelemetryStore.getState().data['drone-2']?.global_position?.position.height).toBe(0);
  });

  it('useDeviceSubscriptions subscribes exclusively via subscribeDevice (no per-attribute duplicates)', () => {
    const subSpy = vi.spyOn(socketClient, 'subscribe').mockReturnValue(() => undefined);
    const subDevSpy = vi.spyOn(socketClient, 'subscribeDevice').mockReturnValue(() => undefined);

    function Harness() {
      useDeviceSubscriptions([{ id: 'drone-1', type: 'drone', name: 'Drone 1', dockId: 'dock-1' }], 'flytbase');
      return null;
    }

    const { unmount } = render(<Harness />);
    expect(subDevSpy).toHaveBeenCalledTimes(1);
    expect(subDevSpy).toHaveBeenCalledWith('flytbase', 'drone-1', expect.any(Function));
    expect(subSpy).not.toHaveBeenCalled();
    unmount();
  });
});
