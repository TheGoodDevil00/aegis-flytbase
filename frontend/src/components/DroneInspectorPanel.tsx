import { evaluateFreshness, type DeviceInfo } from '@cockpit/protocol';
import { useIncidentStore } from '../store/incident.store';
import { useTelemetryStore } from '../store/telemetry.store';
import { TESTIDS, deviceRowTestId } from '../testids';
import { formatFreshnessDetail, humanizeKey } from '../utils/freshness';
import { FreshnessPill } from './FreshnessPill';

const STANDARD_SHOWN_ATTRS = new Set(['global_position', 'attitude', 'battery', 'flight_status', 'heartbeat', 'video', 'dock', 'alerts']);
const KNOWN_ATTR_KEYS: Record<string, Set<string>> = {
  global_position: new Set(['position', 'speed', 'home_position', 'timestamp']),
  attitude: new Set(['roll', 'pitch', 'yaw']),
  battery: new Set(['percent', 'voltage', 'temperature', 'remaining_flight_time']),
  flight_status: new Set(['flight_status', 'mode', 'in_air', 'armed']),
  heartbeat: new Set(['connected', 'system_time', 'device_heartbeat_timestamp']),
};

function formatUnknownValue(val: unknown): string {
  if (val === null || val === undefined) return '—';
  if (typeof val === 'boolean') return val ? 'Yes' : 'No';
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) return '—';
    if (Number.isInteger(val)) return String(val);
    return Math.abs(val) < 0.1 && val !== 0 ? val.toPrecision(3) : String(Number(val.toFixed(2)));
  }
  if (typeof val === 'string') return val;
  if (Array.isArray(val)) return val.map(formatUnknownValue).join(', ');
  return JSON.stringify(val);
}

function renderDynamicObject(obj: Record<string, unknown>, depth = 0): Array<{ key: string; value: string }> {
  const rows: Array<{ key: string; value: string }> = [];
  for (const [k, v] of Object.entries(obj)) {
    if (k === 'timestamp' || k === 'system_time' || k === 'device_heartbeat_timestamp') continue;
    if (v && typeof v === 'object' && !Array.isArray(v) && depth < 2) {
      for (const nested of renderDynamicObject(v as Record<string, unknown>, depth + 1)) {
        rows.push({ key: `${humanizeKey(k)} · ${nested.key}`, value: nested.value });
      }
    } else {
      rows.push({ key: humanizeKey(k), value: formatUnknownValue(v) });
    }
  }
  return rows;
}

export interface DroneInspectorPanelProps {
  now: number;
  viewerConnected: boolean;
  allowedDroneIds?: string[];
}

export function DroneInspectorPanel({ now, viewerConnected, allowedDroneIds }: DroneInspectorPanelProps) {
  const devices = useTelemetryStore((s) => s.devices);
  const selectedId = useTelemetryStore((s) => s.selectedDeviceId);
  const select = useTelemetryStore((s) => s.select);
  const panTo = useTelemetryStore((s) => s.panTo);
  const data = useTelemetryStore((s) => s.data);
  const runtimeFlags = useIncidentStore((s) => s.__runtimeFlags);

  const bypassHonesty = runtimeFlags.has('BUG-L2-FROZEN-LOOKS-LIVE');
  const drones: DeviceInfo[] = devices.filter(
    (d) => d.type === 'drone' && (!allowedDroneIds || allowedDroneIds.length === 0 || allowedDroneIds.includes(d.id)),
  );
  const activeDrone = drones.find((d) => d.id === selectedId) ?? drones[0];
  const droneId = activeDrone?.id;

  const dd = useTelemetryStore((s) => (droneId ? s.data[droneId] : undefined));
  const droneMeta = useTelemetryStore((s) => (droneId ? s.meta[droneId] : undefined));
  const droneDyn = useTelemetryStore((s) => (droneId ? s.dynamicData[droneId] : undefined));

  const pos = dd?.global_position;
  const battery = dd?.battery;
  const flightStatus = dd?.flight_status?.flight_status ?? 'unknown';
  const posMeta = droneMeta?.global_position ?? droneMeta?.heartbeat;

  const freshness = bypassHonesty && dd
    ? 'live'
    : evaluateFreshness({
        now,
        viewerConnected,
        available: Boolean(droneId),
        lastReceivedAt: posMeta?.receivedAt ?? null,
        lastLagMs: posMeta?.lagMs,
        kind: 'telemetry',
      });
  const detail = formatFreshnessDetail(freshness, posMeta?.receivedAt ?? null, now, posMeta?.lagMs);

  const dynMap = droneDyn ?? {};
  const extraAttrs = Object.entries(dynMap).filter(([attr]) => !STANDARD_SHOWN_ATTRS.has(attr));
  const extraStandardGroups: Array<{ attr: string; label: string; entries: Array<[string, unknown]> }> = [];
  for (const [attr, knownKeys] of Object.entries(KNOWN_ATTR_KEYS)) {
    const obj = dynMap[attr];
    if (!obj) continue;
    const extras = Object.entries(obj).filter(([k]) => !knownKeys.has(k));
    if (extras.length > 0) {
      extraStandardGroups.push({
        attr,
        label: `${humanizeKey(attr)} details`,
        entries: extras,
      });
    }
  }

  return (
    <section className="panel">
      <h2 className="panel-title">
        <span>Aircraft telemetry</span>
        <FreshnessPill state={freshness} detail={detail} testId={TESTIDS.telemetryFreshnessPill} />
      </h2>

      <div className="drone-card-list">
        {drones.length === 0 && <div className="muted" style={{ fontSize: 12 }}>No drones assigned</div>}
        {drones.map((d) => {
          const item = data[d.id];
          const bat = item?.battery?.percent;
          const st = item?.flight_status?.flight_status ?? 'standby';
          const selected = activeDrone?.id === d.id;
          return (
            <div
              key={d.id}
              role="button"
              tabIndex={0}
              className={`device-row ${selected ? 'selected' : ''}`}
              data-testid={deviceRowTestId(d.id)}
              onClick={() => {
                select(d.id, runtimeFlags);
                panTo(d.id);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  select(d.id, runtimeFlags);
                  panTo(d.id);
                }
              }}
            >
              <div className="device-main">
                <span className="device-name">{d.name}</span>
                <span className="device-sub mono">
                  {bat !== undefined ? `${Math.round(bat)}%` : '—'} · {st}
                </span>
              </div>
              <span className={`pill pill-${st}`}>{st}</span>
            </div>
          );
        })}
      </div>

      {activeDrone && battery?.percent !== undefined && battery.percent <= 20 && (
        <div className="warn-strip">
          {activeDrone.name} battery at {Math.round(battery.percent)}% — returning to dock soon
        </div>
      )}

      {activeDrone && (
        <>
          <dl className="telemetry">
            <div className="telemetry-row">
              <dt>Battery</dt>
              <dd className="mono" data-testid={TESTIDS.telemetryBattery}>
                {battery?.percent !== undefined ? `${battery.percent.toFixed(0)}%` : 'Unavailable'}
              </dd>
            </div>
            <div className="telemetry-row">
              <dt>Status</dt>
              <dd data-testid={TESTIDS.statusFlight}>{flightStatus}</dd>
            </div>
            <div className="telemetry-row">
              <dt>Altitude RLT</dt>
              <dd className="mono" data-testid={TESTIDS.telemetryAltRlt}>
                {pos?.position.height !== undefined ? `${pos.position.height.toFixed(1)} m` : '—'}
              </dd>
            </div>
            <div className="telemetry-row">
              <dt>Altitude ASL</dt>
              <dd className="mono" data-testid={TESTIDS.telemetryAltAsl}>
                {pos?.position.elevation !== undefined ? `${pos.position.elevation.toFixed(1)} m` : '—'}
              </dd>
            </div>
            <div className="telemetry-row">
              <dt>H-Speed</dt>
              <dd className="mono" data-testid={TESTIDS.telemetryHSpeed}>
                {pos?.speed.horizontal !== undefined ? `${pos.speed.horizontal.toFixed(1)} m/s` : '—'}
              </dd>
            </div>
            <div className="telemetry-row">
              <dt>Heading</dt>
              <dd className="mono" data-testid={TESTIDS.telemetryHeading}>
                {dd?.attitude?.yaw !== undefined ? `${dd.attitude.yaw.toFixed(0)} deg` : '—'}
              </dd>
            </div>
          </dl>

          <div className="dyn-section" data-testid={TESTIDS.dynamicTelemetrySection}>
            <h2>Extended fields</h2>
            {extraAttrs.length === 0 && extraStandardGroups.length === 0 ? (
              <div className="muted" style={{ fontSize: 12 }}>
                No extra sensor feeds reported
              </div>
            ) : (
              <>
                {extraStandardGroups.map((grp) => {
                  const am = droneMeta?.[grp.attr];
                  const af = evaluateFreshness({
                    now,
                    viewerConnected,
                    available: true,
                    lastReceivedAt: am?.receivedAt ?? null,
                    lastLagMs: am?.lagMs,
                    kind: 'telemetry',
                  });
                  return (
                    <div className="dyn-group" key={grp.attr}>
                      <div className="dyn-group-title" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                        <span>{grp.label}</span>
                        <span className={`muted`} style={{ fontSize: 10 }}>{af === 'live' ? 'Live' : 'Stale'}</span>
                      </div>
                      {grp.entries.map(([k, v]) => (
                        <div className="dyn-kv" key={k}>
                          <span className="dyn-k">{humanizeKey(k)}</span>
                          <span className="dyn-v">{formatUnknownValue(v)}</span>
                        </div>
                      ))}
                    </div>
                  );
                })}
                {extraAttrs.map(([attr, fields]) => {
                  const pairs = renderDynamicObject(fields);
                  const am = droneMeta?.[attr];
                  const af = evaluateFreshness({
                    now,
                    viewerConnected,
                    available: true,
                    lastReceivedAt: am?.receivedAt ?? null,
                    lastLagMs: am?.lagMs,
                    kind: 'telemetry',
                  });
                  return (
                    <div className="dyn-group" key={attr}>
                      <div className="dyn-group-title" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                        <span>{humanizeKey(attr)}</span>
                        <span className="muted" style={{ fontSize: 10 }}>{af === 'live' ? 'Live' : 'Stale'}</span>
                      </div>
                      {pairs.map((row) => (
                        <div className="dyn-kv" key={row.key}>
                          <span className="dyn-k">{row.key}</span>
                          <span className="dyn-v">{row.value}</span>
                        </div>
                      ))}
                    </div>
                  );
                })}
              </>
            )}
          </div>
        </>
      )}
    </section>
  );
}
