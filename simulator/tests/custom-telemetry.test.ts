import { describe, expect, it } from 'vitest';
import { World } from '../src/world.js';

function makeWorld() {
  return new World({
    orgId: 'flytbase',
    drones: 2,
    seed: 42,
    speed: 1,
    tickMs: 500,
    home: { latitude: 18.5613, longitude: 73.6944 },
    homeElevation: 550,
  });
}

describe('custom telemetry', () => {
  it('merges extra fields into standard battery payloads and clears on delete/reset', () => {
    const world = makeWorld();
    world.start();
    const res = world.setCustomTelemetry({
      deviceId: 'drone-1',
      attribute: 'battery',
      fields: { cell_delta_mv: 18, cycle_count: 142 },
    });
    expect(res).toEqual({ ok: true });

    world.step(); // tick 1 (fast)
    const msgs = world.step(); // tick 2 (slow)
    const battery = msgs.find((m) => m.topic === 'flytbase/drone-1/telemetry/battery');
    expect(battery).toBeDefined();
    expect(battery?.payload).toMatchObject({ cell_delta_mv: 18, cycle_count: 142 });

    world.clearCustomTelemetry('drone-1', 'battery');
    world.step();
    const afterClear = world.step().find((m) => m.topic === 'flytbase/drone-1/telemetry/battery');
    expect((afterClear?.payload as Record<string, unknown>).cell_delta_mv).toBeUndefined();

    world.setCustomTelemetry({ deviceId: 'drone-1', attribute: 'battery', fields: { cell_delta_mv: 22 } });
    world.reset();
    world.start();
    world.step();
    const afterReset = world.step().find((m) => m.topic === 'flytbase/drone-1/telemetry/battery');
    expect((afterReset?.payload as Record<string, unknown>).cell_delta_mv).toBeUndefined();
  });

  it('publishes brand-new dynamic attribute topics at slow tick (1 Hz)', () => {
    const world = makeWorld();
    world.start();
    expect(world.setCustomTelemetry({ deviceId: 'missing', attribute: 'gas_sensor', fields: { h2s_ppm: 1 } }).ok).toBe(false);

    world.setCustomTelemetry({
      deviceId: 'drone-1',
      attribute: 'gas_sensor',
      fields: { h2s_ppm: 14.2, plume_alert: true },
    });

    const tick1 = world.step();
    expect(tick1.find((m) => m.topic === 'flytbase/drone-1/telemetry/gas_sensor')).toBeUndefined();

    const tick2 = world.step();
    const gas = tick2.find((m) => m.topic === 'flytbase/drone-1/telemetry/gas_sensor');
    expect(gas).toBeDefined();
    expect(gas?.payload).toMatchObject({ h2s_ppm: 14.2, plume_alert: true });
    expect(typeof (gas?.payload as { timestamp: unknown }).timestamp).toBe('number');
  });
});
