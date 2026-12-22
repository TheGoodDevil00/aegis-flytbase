import { Suspense, lazy, useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { DEVICES_TOPIC } from '@cockpit/protocol';
import type { DeviceInfo, IncidentRecord } from '@cockpit/protocol';
import { apiFetch, onRuntimeFlagsHeader } from '../api/client';
import { config } from '../config';
import { useDeviceSubscriptions } from '../hooks/useDeviceSubscriptions';
import { socketClient } from '../socket/socket-client';
import { loadIncidentSession, useIncidentStore } from '../store/incident.store';
import { useTelemetryStore } from '../store/telemetry.store';
import { TESTIDS } from '../testids';
import { AlertToasts } from '../components/AlertToasts';
import { DeviceList } from '../components/DeviceList';
import { SocketBadge } from '../components/SocketBadge';
import { StartIncidentModal } from '../components/StartIncidentModal';
import { TelemetryPanel } from '../components/TelemetryPanel';
import { VideoTile } from '../components/VideoTile';

const CesiumMap = lazy(() => import('../components/CesiumMap').then((m) => ({ default: m.CesiumMap })));

export function CockpitPage() {
  const navigate = useNavigate();
  const devices = useTelemetryStore((s) => s.devices);
  const setDevices = useTelemetryStore((s) => s.setDevices);
  const [showStartModal, setShowStartModal] = useState(false);
  const [activeIncidents, setActiveIncidents] = useState<IncidentRecord[]>([]);

  useEffect(() => {
    const unsubFlagsHeader = onRuntimeFlagsHeader((flags) => useIncidentStore.getState().setRuntimeFlags(flags));
    const unsubFlagsSocket = socketClient.onRuntimeFlags((flags) => useIncidentStore.getState().setRuntimeFlags(flags));
    socketClient.connect(config.apiUrl, config.orgId);
    const unsubscribe = socketClient.subscribe(DEVICES_TOPIC, (payload) => {
      if (Array.isArray(payload)) setDevices(payload as DeviceInfo[]);
    });
    apiFetch<{ devices: DeviceInfo[] }>('/api/devices')
      .then((res) => {
        if (useTelemetryStore.getState().devices.length === 0) setDevices(res.devices);
      })
      .catch(() => undefined);
    const loadActive = () => {
      apiFetch<{ incidents: IncidentRecord[] }>('/api/incidents/active')
        .then((res) => setActiveIncidents(res.incidents ?? []))
        .catch(() => undefined);
    };
    loadActive();
    const timer = setInterval(loadActive, 5000);
    return () => {
      clearInterval(timer);
      unsubFlagsHeader();
      unsubFlagsSocket();
      unsubscribe();
      socketClient.disconnect();
    };
  }, [setDevices]);

  useDeviceSubscriptions(devices, config.orgId);

  return (
    <div className="cockpit">
      <header className="cockpit-top">
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, overflowX: 'auto', minWidth: 0 }}>
          <div className="brand" style={{ whiteSpace: 'nowrap' }}>FlytBase Cockpit</div>
          {activeIncidents.map((inc, idx) => {
            const hasSession = Boolean(loadIncidentSession(inc.id));
            return hasSession ? (
              <Link
                key={inc.id}
                to={`/incidents/${inc.id}`}
                className="active-incident-strip"
                style={{ whiteSpace: 'nowrap' }}
                data-testid={idx === 0 ? TESTIDS.activeIncidentBanner : undefined}
              >
                <span className={`severity-dot severity-${inc.severity}`} />
                <span>Resume incident · {inc.title}</span>
              </Link>
            ) : (
              <span
                key={inc.id}
                className="active-incident-strip"
                style={{ whiteSpace: 'nowrap', cursor: 'default' }}
                data-testid={idx === 0 ? TESTIDS.activeIncidentBanner : undefined}
              >
                <span className={`severity-dot severity-${inc.severity}`} />
                <span>{inc.title} · Active — join via link</span>
              </span>
            );
          })}
        </div>
        <div className="top-right">
          <button
            type="button"
            className="btn btn-primary btn-small"
            data-testid={TESTIDS.startIncidentBtn}
            onClick={() => setShowStartModal(true)}
          >
            Start incident
          </button>
          <SocketBadge />
          <a className="dashboard-link" href={`${config.apiUrl}/dashboard`} target="_blank" rel="noreferrer">
            Control panel
          </a>
        </div>
      </header>
      <aside className="cockpit-left">
        <DeviceList />
        <TelemetryPanel />
      </aside>
      <main className="cockpit-map">
        <Suspense fallback={<div className="map-loading">Loading map…</div>}>
          <CesiumMap />
        </Suspense>
        <VideoTile />
      </main>
      <AlertToasts />
      {showStartModal && (
        <StartIncidentModal
          devices={devices}
          onClose={() => setShowStartModal(false)}
          onCreated={(incidentId) => {
            setShowStartModal(false);
            navigate(`/incidents/${incidentId}`);
          }}
        />
      )}
    </div>
  );
}
