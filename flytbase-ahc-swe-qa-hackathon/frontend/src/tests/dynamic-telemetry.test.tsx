import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { DroneInspectorPanel } from '../components/DroneInspectorPanel';
import { useTelemetryStore } from '../store/telemetry.store';
import { TESTIDS } from '../testids';

describe('DroneInspectorPanel dynamic schema-agnostic telemetry', () => {
  beforeEach(() => {
    useTelemetryStore.getState().reset();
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
    expect(dyn.textContent).toContain('14.20');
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

  it('retains previous drone flight telemetry under BUG-L2-TELEM-STALE-CLOSURE despite standby tick', () => {
    const now = Date.now();
    const bugFlags = new Set(['BUG-L2-TELEM-STALE-CLOSURE'] as const);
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
      bugFlags as Set<never>,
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
      bugFlags as Set<never>,
    );

    store.select('drone-2', bugFlags as Set<never>);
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
      bugFlags as Set<never>,
    );

    expect(useTelemetryStore.getState().data['drone-2']?.global_position?.position.height).toBe(28);
  });
});
