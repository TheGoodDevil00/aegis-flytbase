import { create } from 'zustand';
import type {
  AlertPayload,
  AttitudePayload,
  BatteryPayload,
  BugId,
  DeviceInfo,
  DockPayload,
  FlightStatusPayload,
  GlobalPositionPayload,
  HeartbeatPayload,
  TelemetryAttribute,
  VideoPayload,
  WildcardTelemetryEnvelope,
} from '@cockpit/protocol';

export interface DeviceData {
  heartbeat?: HeartbeatPayload;
  global_position?: GlobalPositionPayload;
  attitude?: AttitudePayload;
  battery?: BatteryPayload;
  flight_status?: FlightStatusPayload;
  video?: VideoPayload;
  dock?: DockPayload;
}

export interface AttributeMeta {
  receivedAt: number;
  sourceTimestamp: number | null;
  lagMs: number;
}

export interface RigAlert extends AlertPayload {
  id: string;
  deviceId: string;
}

export type TrackPoint = [lon: number, lat: number, asl: number];

const MAX_ALERTS = 20;
const MAX_TRACK = 2000;
const KNOWN_ATTRS = new Set<string>([
  'heartbeat',
  'global_position',
  'attitude',
  'battery',
  'flight_status',
  'alerts',
  'video',
  'dock',
]);

let alertSeq = 0;

function extractSourceTimestamp(payload: unknown): number | null {
  if (!payload || typeof payload !== 'object') return null;
  const p = payload as Record<string, unknown>;
  if (typeof p.timestamp === 'number' && Number.isFinite(p.timestamp)) return p.timestamp;
  if (typeof p.device_heartbeat_timestamp === 'number' && Number.isFinite(p.device_heartbeat_timestamp)) {
    return p.device_heartbeat_timestamp;
  }
  if (typeof p.system_time === 'number' && Number.isFinite(p.system_time)) return p.system_time;
  return null;
}

export interface TelemetryState {
  devices: DeviceInfo[];
  selectedDeviceId: string | null;
  data: Record<string, DeviceData>;
  meta: Record<string, Record<string, AttributeMeta>>;
  dynamicData: Record<string, Record<string, Record<string, unknown>>>;
  track: Record<string, TrackPoint[]>;
  alerts: RigAlert[];
  /** Bumped by panTo(); the map flies to the device when it sees a new seq. */
  panRequest: { deviceId: string; seq: number } | null;
  setDevices: (devices: DeviceInfo[]) => void;
  select: (deviceId: string, bugFlags?: Set<BugId>) => void;
  panTo: (deviceId: string) => void;
  applyPayload: (deviceId: string, attribute: TelemetryAttribute, payload: unknown, bugFlags?: Set<BugId>) => void;
  applyWildcardEnvelope: (env: WildcardTelemetryEnvelope, bugFlags?: Set<BugId>) => void;
  pushAlert: (deviceId: string, alert: AlertPayload) => void;
  dismissAlert: (id: string) => void;
  reset: () => void;
}

const staleClosureHeldIds = new Set<string>();
const clockSkewBaselines = new Map<string, { minOffsetMs: number; samples: number }>();

function computeRelativeLagMs(deviceId: string, receivedAt: number, sourceTimestamp: number | null): number {
  if (sourceTimestamp === null) return 0;
  const rawOffset = receivedAt - sourceTimestamp;
  const prev = clockSkewBaselines.get(deviceId);
  if (!prev) {
    // Cap initial learned positive baseline at 400ms so pre-existing socket-delay
    // on cold page load is never absorbed as clock skew.
    const capped = Math.min(400, rawOffset);
    clockSkewBaselines.set(deviceId, { minOffsetMs: capped, samples: 1 });
    return Math.max(0, rawOffset - capped);
  }
  const minOffsetMs = Math.min(400, rawOffset < prev.minOffsetMs ? rawOffset : prev.minOffsetMs);
  if (prev.samples < 5 || minOffsetMs < prev.minOffsetMs) {
    clockSkewBaselines.set(deviceId, { minOffsetMs, samples: prev.samples + 1 });
  }
  const baseline = Math.min(400, prev.minOffsetMs, minOffsetMs);
  return Math.max(0, rawOffset - baseline);
}

function normalizeDynamicObject(payload: unknown): Record<string, unknown> | null {
  if (payload === null || payload === undefined) return null;
  if (typeof payload === 'object' && !Array.isArray(payload)) {
    return payload as Record<string, unknown>;
  }
  return { value: payload };
}

export const useTelemetryStore = create<TelemetryState>((set, get) => ({
  devices: [],
  selectedDeviceId: null,
  panRequest: null,
  data: {},
  meta: {},
  dynamicData: {},
  track: {},
  alerts: [],

  setDevices(devices) {
    const { selectedDeviceId: current, data, meta, dynamicData, track } = get();
    const ids = new Set(devices.map((d) => d.id));
    const stillThere = current !== null && ids.has(current);
    const firstDrone = devices.find((d) => d.type === 'drone')?.id ?? devices[0]?.id ?? null;
    const prune = <T,>(rec: Record<string, T>): Record<string, T> =>
      Object.fromEntries(Object.entries(rec).filter(([id]) => ids.has(id)));
    set({
      devices,
      selectedDeviceId: stillThere ? current : firstDrone,
      data: prune(data),
      meta: prune(meta),
      dynamicData: prune(dynamicData),
      track: prune(track),
    });
  },

  select(deviceId, bugFlags) {
    const staleClosureBug = bugFlags?.has('BUG-L2-TELEM-STALE-CLOSURE') ?? false;
    const prevId = get().selectedDeviceId;
    if (staleClosureBug && prevId && prevId !== deviceId) {
      const prevData = get().data[prevId];
      if (prevData) {
        staleClosureHeldIds.add(deviceId);
        set((s) => ({
          selectedDeviceId: deviceId,
          data: {
            ...s.data,
            [deviceId]: {
              ...(s.data[deviceId] ?? {}),
              ...(prevData.global_position ? { global_position: prevData.global_position } : {}),
              ...(prevData.flight_status ? { flight_status: prevData.flight_status } : {}),
              ...(prevData.battery ? { battery: prevData.battery } : {}),
            },
          },
        }));
        return;
      }
    }
    if (!staleClosureBug) staleClosureHeldIds.clear();
    set({ selectedDeviceId: deviceId });
  },

  panTo(deviceId) {
    set({ panRequest: { deviceId, seq: (get().panRequest?.seq ?? 0) + 1 } });
  },

  applyPayload(deviceId, attribute, payload, bugFlags) {
    if (attribute === 'alerts') {
      get().pushAlert(deviceId, payload as AlertPayload);
      return;
    }
    const staleClosureBug = bugFlags?.has('BUG-L2-TELEM-STALE-CLOSURE') ?? false;
    if (!staleClosureBug && staleClosureHeldIds.size > 0) staleClosureHeldIds.clear();

    const receivedAt = Date.now();
    const sourceTimestamp = extractSourceTimestamp(payload);
    const existingMeta = get().meta[deviceId]?.[attribute];

    if (
      !staleClosureBug &&
      sourceTimestamp !== null &&
      existingMeta?.sourceTimestamp !== null &&
      existingMeta?.sourceTimestamp !== undefined &&
      sourceTimestamp < existingMeta.sourceTimestamp &&
      existingMeta.sourceTimestamp - sourceTimestamp < 30_000
    ) {
      return;
    }

    const lagMs = computeRelativeLagMs(deviceId, receivedAt, sourceTimestamp);
    const dynObj = normalizeDynamicObject(payload);

    set((s) => {
      const holdBlocked =
        staleClosureBug &&
        staleClosureHeldIds.has(deviceId) &&
        (attribute === 'global_position' || attribute === 'flight_status' || attribute === 'battery');
      const next: DeviceData = holdBlocked
        ? (s.data[deviceId] ?? {})
        : { ...(s.data[deviceId] ?? {}), [attribute]: payload };
      const nextMeta = {
        ...(s.meta[deviceId] ?? {}),
        [attribute]: { receivedAt, sourceTimestamp, lagMs },
      };
      const patch: Partial<TelemetryState> = {
        data: { ...s.data, [deviceId]: next },
        meta: { ...s.meta, [deviceId]: nextMeta },
      };
      if (dynObj) {
        const prevDyn = s.dynamicData[deviceId] ?? {};
        patch.dynamicData = {
          ...s.dynamicData,
          [deviceId]: {
            ...prevDyn,
            [attribute]: dynObj,
          },
        };
      }
      if (attribute === 'global_position' && !holdBlocked) {
        const p = (payload as GlobalPositionPayload).position;
        const prev = s.track[deviceId] ?? [];
        const appended = [...prev, [p.longitude, p.latitude, p.elevation] as TrackPoint];
        patch.track = { ...s.track, [deviceId]: appended.length > MAX_TRACK ? appended.slice(-MAX_TRACK) : appended };
      }
      return patch;
    });
  },

  applyWildcardEnvelope(env, bugFlags) {
    const staleClosureBug = bugFlags?.has('BUG-L2-TELEM-STALE-CLOSURE') ?? false;
    if (!staleClosureBug && staleClosureHeldIds.size > 0) staleClosureHeldIds.clear();

    const { deviceId, attribute, payload } = env;
    const receivedAt = Date.now();
    const sourceTimestamp = extractSourceTimestamp(payload);
    const existingMeta = get().meta[deviceId]?.[attribute];

    // Out-of-order guard: drop older packet unless simulator clock jumped back > 30s (reset).
    if (
      !staleClosureBug &&
      sourceTimestamp !== null &&
      existingMeta?.sourceTimestamp !== null &&
      existingMeta?.sourceTimestamp !== undefined &&
      sourceTimestamp < existingMeta.sourceTimestamp &&
      existingMeta.sourceTimestamp - sourceTimestamp < 30_000
    ) {
      return;
    }

    const lagMs = computeRelativeLagMs(deviceId, receivedAt, sourceTimestamp);
    const dynObj = normalizeDynamicObject(payload);

    set((s) => {
      const nextMeta = {
        ...(s.meta[deviceId] ?? {}),
        [attribute]: { receivedAt, sourceTimestamp, lagMs },
      };
      const nextDynamic = {
        ...(s.dynamicData[deviceId] ?? {}),
        ...(dynObj ? { [attribute]: dynObj } : {}),
      };
      const nextState: Partial<TelemetryState> = {
        meta: { ...s.meta, [deviceId]: nextMeta },
        dynamicData: { ...s.dynamicData, [deviceId]: nextDynamic },
      };

      // Bleed battery / global_position / flight_status into selected drone when mutant is active.
      if (
        staleClosureBug &&
        s.selectedDeviceId &&
        s.selectedDeviceId !== deviceId &&
        (attribute === 'global_position' || attribute === 'battery' || attribute === 'flight_status')
      ) {
        const bleedTarget = s.selectedDeviceId;
        staleClosureHeldIds.add(bleedTarget);
        const bled: DeviceData = { ...(s.data[bleedTarget] ?? {}), [attribute]: payload };
        nextState.data = { ...s.data, [bleedTarget]: bled };
      }

      if (KNOWN_ATTRS.has(attribute)) {
        if (attribute === 'alerts') {
          const entry: RigAlert = { ...(payload as AlertPayload), deviceId, id: `a-${++alertSeq}` };
          const alerts = [...s.alerts, entry];
          nextState.alerts = alerts.length > MAX_ALERTS ? alerts.slice(-MAX_ALERTS) : alerts;
        } else {
          const holdBlocked =
            staleClosureBug &&
            staleClosureHeldIds.has(deviceId) &&
            (attribute === 'global_position' || attribute === 'flight_status' || attribute === 'battery');
          if (!holdBlocked) {
            const baseData = nextState.data ?? s.data;
            const nextData: DeviceData = { ...(baseData[deviceId] ?? {}), [attribute]: payload };
            nextState.data = { ...baseData, [deviceId]: nextData };
            if (attribute === 'global_position') {
              const p = (payload as GlobalPositionPayload).position;
              const prev = s.track[deviceId] ?? [];
              const appended = [...prev, [p.longitude, p.latitude, p.elevation] as TrackPoint];
              nextState.track = {
                ...s.track,
                [deviceId]: appended.length > MAX_TRACK ? appended.slice(-MAX_TRACK) : appended,
              };
            }
          }
        }
      }

      return nextState;
    });
  },

  pushAlert(deviceId, alert) {
    set((s) => {
      const entry: RigAlert = { ...alert, deviceId, id: `a-${++alertSeq}` };
      const alerts = [...s.alerts, entry];
      return { alerts: alerts.length > MAX_ALERTS ? alerts.slice(-MAX_ALERTS) : alerts };
    });
  },

  dismissAlert(id) {
    set((s) => ({ alerts: s.alerts.filter((a) => a.id !== id) }));
  },

  reset() {
    staleClosureHeldIds.clear();
    clockSkewBaselines.clear();
    set({
      devices: [],
      selectedDeviceId: null,
      data: {},
      meta: {},
      dynamicData: {},
      track: {},
      alerts: [],
      panRequest: null,
    });
  },
}));
