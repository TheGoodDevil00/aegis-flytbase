import { useEffect } from 'react';
import type { DeviceInfo } from '@cockpit/protocol';
import { socketClient } from '../socket/socket-client';
import { useIncidentStore } from '../store/incident.store';
import { useTelemetryStore } from '../store/telemetry.store';

export function useDeviceSubscriptions(devices: DeviceInfo[], orgId: string): void {
  const applyWildcardEnvelope = useTelemetryStore((s) => s.applyWildcardEnvelope);

  useEffect(() => {
    const unsubs: Array<() => void> = [];
    for (const d of devices) {
      unsubs.push(
        socketClient.subscribeDevice(orgId, d.id, (env) => {
          applyWildcardEnvelope(env, useIncidentStore.getState().__runtimeFlags);
        }),
      );
    }
    return () => {
      for (const u of unsubs) u();
    };
  }, [devices, orgId, applyWildcardEnvelope]);
}
