import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import {
  INCIDENT_SOCKET_EVENTS,
  type AgencyRole,
  type ContextRef,
  type GeoPoint,
  type IncidentStateBundle,
  type Participant,
  type SitRepDigest,
} from '@cockpit/protocol';
import { ApiError, apiFetch, onRuntimeFlagsHeader } from '../api/client';
import { config } from '../config';
import { useDeviceSubscriptions } from '../hooks/useDeviceSubscriptions';
import { useFreshnessTicker } from '../hooks/useFreshnessTicker';
import { socketClient } from '../socket/socket-client';
import { loadIncidentSession, useIncidentStore, type MapToolMode } from '../store/incident.store';
import { useTelemetryStore } from '../store/telemetry.store';
import { TESTIDS } from '../testids';
import { CommsPanel } from '../components/CommsPanel';
import { DroneInspectorPanel } from '../components/DroneInspectorPanel';
import { FlashOrderBanner } from '../components/FlashOrderBanner';
import { FreshnessPill } from '../components/FreshnessPill';
import {
  IconCameraCapture,
  IconCopy,
  IconCrosshair,
  IconDrone,
  IconMapPin,
  IconPolygon,
  IconRadio,
  IconShieldAlert,
  IconSlashLine,
  IconUsers,
  IconVideo,
  IconX,
} from '../components/Icons';
import { IncidentTopBar } from '../components/IncidentTopBar';
import { RosterPanel } from '../components/RosterPanel';
import { SitRepModal } from '../components/SitRepModal';
import { VideoTile } from '../components/VideoTile';

const CesiumMap = lazy(() => import('../components/CesiumMap').then((m) => ({ default: m.CesiumMap })));

function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia(query).matches : false,
  );
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia(query);
    const onChange = (e: MediaQueryListEvent) => setMatches(e.matches);
    setMatches(mq.matches);
    mq.addEventListener?.('change', onChange);
    return () => mq.removeEventListener?.('change', onChange);
  }, [query]);
  return matches;
}

export function IncidentRoomPage() {
  const { incidentId = '' } = useParams();
  const navigate = useNavigate();
  const now = useFreshnessTicker(1000);
  const isNarrow = useMediaQuery('(max-width: 900px)');

  const session = useIncidentStore((s) => s.session);
  const incident = useIncidentStore((s) => s.incident);
  const selfParticipantId = useIncidentStore((s) => s.selfParticipantId);
  const isOwner = useIncidentStore((s) => s.isOwner);
  const participants = useIncidentStore((s) => s.participants);
  const annotations = useIncidentStore((s) => s.annotations);
  const messages = useIncidentStore((s) => s.messages);
  const observations = useIncidentStore((s) => s.observations);
  const droneRequests = useIncidentStore((s) => s.droneRequests);
  const sitrep = useIncidentStore((s) => s.sitrep);
  const lowBandwidthMode = useIncidentStore((s) => s.lowBandwidthMode);
  const desktopLayoutMode = useIncidentStore((s) => s.desktopLayoutMode);
  const mobileActiveTab = useIncidentStore((s) => s.mobileActiveTab);
  const mapTool = useIncidentStore((s) => s.mapTool);
  const queuedMessageIds = useIncidentStore((s) => s.queuedMessageIds);
  const closedNotice = useIncidentStore((s) => s.closedNotice);
  const pendingMapFocus = useIncidentStore((s) => s.pendingMapFocus);

  const devices = useTelemetryStore((s) => s.devices);
  const setDevices = useTelemetryStore((s) => s.setDevices);
  const telemetryMeta = useTelemetryStore((s) => s.meta);

  const [loadError, setLoadError] = useState<string | null>(null);
  const [viewerConnected, setViewerConnected] = useState(() => socketClient.status === 'connected');
  const [viewModeOverride, setViewModeOverride] = useState<'auto' | 'field' | 'command'>('auto');
  const [showInvite, setShowInvite] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [showHandover, setShowHandover] = useState(false);
  const [showEndConfirm, setShowEndConfirm] = useState(false);
  const [draftLabel, setDraftLabel] = useState('');
  const [draftTeam, setDraftTeam] = useState<AgencyRole | ''>('');
  const [directTarget, setDirectTarget] = useState<Participant | null>(null);
  const [pendingFrame, setPendingFrame] = useState<{ dataUrl: string; deviceId: string } | null>(null);
  const [requestedCommsTab, setRequestedCommsTab] = useState<{ tab: 'messages' | 'observations' | 'requests'; seq: number } | null>(null);
  const [dismissedDataSaverHint, setDismissedDataSaverHint] = useState(false);
  const [pendingSitrep, setPendingSitrep] = useState<SitRepDigest | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState(false);

  const autoSitrepShownRef = useRef(false);
  const wasConnectedRef = useRef(false);

  const isFieldMode = viewModeOverride === 'field' || (viewModeOverride === 'auto' && isNarrow);
  const isFieldModeRef = useRef(isFieldMode);
  isFieldModeRef.current = isFieldMode;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (showInvite) setShowInvite(false);
      else if (showHandover) setShowHandover(false);
      else if (showEndConfirm) setShowEndConfirm(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [showInvite, showHandover, showEndConfirm]);

  const highLagDetected = useMemo(() => {
    for (const perDevice of Object.values(telemetryMeta)) {
      for (const m of Object.values(perDevice)) {
        if (m.lagMs > 2500) return true;
      }
    }
    return false;
  }, [telemetryMeta]);

  useEffect(() => {
    const saved = loadIncidentSession(incidentId);
    if (!saved) {
      setLoadError('Access token missing for this incident');
      return;
    }
    const store = useIncidentStore.getState();
    store.setSession(saved);

    const unsubFlagsHeader = onRuntimeFlagsHeader((flags) => store.setRuntimeFlags(flags));
    const unsubFlagsSocket = socketClient.onRuntimeFlags((flags) => store.setRuntimeFlags(flags));

    let mounted = true;
    apiFetch<IncidentStateBundle>(`/api/incidents/${encodeURIComponent(incidentId)}`, {
      token: saved.participantToken,
    })
      .then((bundle) => {
        if (!mounted) return;
        store.hydrateFromBundle(bundle);
        setDevices(bundle.devices);

        // Auto-open Situation brief for late joiners on desktop when no unacked urgent order is waiting.
        // In field mode or when urgent orders are unacknowledged, surface a non-blocking pill instead.
        const ageMs = Date.now() - bundle.incident.startedAt;
        const hasUnackedUrgent = bundle.messages.some(
          (m) =>
            m.priority === 'urgent_order' &&
            m.sender.id !== bundle.selfParticipantId &&
            (!bundle.selfParticipantId || !m.ackedBy.includes(bundle.selfParticipantId)),
        );
        if (!autoSitrepShownRef.current && (ageMs > 20_000 || bundle.recentEvents.length > 3)) {
          autoSitrepShownRef.current = true;
          apiFetch<SitRepDigest>(`/api/incidents/${encodeURIComponent(incidentId)}/sitrep`, {
            token: saved.participantToken,
          })
            .then((digest) => {
              if (!mounted) return;
              if (isFieldModeRef.current || hasUnackedUrgent) {
                setPendingSitrep(digest);
              } else {
                store.setSitrep(digest);
              }
            })
            .catch(() => undefined);
        }
      })
      .catch((err) => {
        if (!mounted) return;
        if (err instanceof ApiError && err.status === 410) store.markClosed();
        else setLoadError((err as Error).message);
      });

    socketClient.connect(config.apiUrl, config.orgId, { incidentToken: saved.participantToken });
    const unsubStatus = socketClient.onStatus((s) => {
      const connected = s === 'connected';
      setViewerConnected(connected);
      if (connected && (wasConnectedRef.current || useIncidentStore.getState().outbox.length > 0)) {
        void useIncidentStore.getState().flushOutboxAndSync();
      }
      if (connected) wasConnectedRef.current = true;
    });
    const unsubPatch = socketClient.onEvent(INCIDENT_SOCKET_EVENTS.STATE_PATCH, (patch) => {
      useIncidentStore.getState().applyPatch(patch as { type: string; payload: unknown });
    });
    const unsubEvent = socketClient.onEvent(INCIDENT_SOCKET_EVENTS.AUDIT_EVENT, (evt) => {
      useIncidentStore.getState().appendAuditEvent(evt as IncidentStateBundle['recentEvents'][number]);
    });
    const unsubClosed = socketClient.onEvent(INCIDENT_SOCKET_EVENTS.CLOSED, () => {
      useIncidentStore.getState().markClosed();
    });

    const onOnline = () => {
      void useIncidentStore.getState().flushOutboxAndSync();
    };
    window.addEventListener('online', onOnline);

    return () => {
      mounted = false;
      window.removeEventListener('online', onOnline);
      unsubFlagsHeader();
      unsubFlagsSocket();
      unsubStatus();
      unsubPatch();
      unsubEvent();
      unsubClosed();
      socketClient.disconnect();
    };
  }, [incidentId, setDevices]);

  useDeviceSubscriptions(devices, config.orgId);

  const openSitrep = useCallback(() => {
    if (!session || !incident) return;
    apiFetch<SitRepDigest>(`/api/incidents/${encodeURIComponent(incident.id)}/sitrep`, {
      token: session.participantToken,
    })
      .then((digest) => useIncidentStore.getState().setSitrep(digest))
      .catch(() => undefined);
  }, [session, incident]);

  const handleMapClick = useCallback(
    (pt: GeoPoint) => {
      const store = useIncidentStore.getState();
      const mode = store.mapTool.mode;
      if (mode === 'set_my_position') {
        void store.updateMyLocation(pt);
        store.setMapToolMode('select');
        return;
      }
      if (mode === 'request_drone') {
        void store.createDroneRequest({ mode: 'inspect_point', coordinates: pt, note: 'Inspect marked spot' });
        store.setMapToolMode('select');
        return;
      }
      store.addDraftPoint(pt);
    },
    [],
  );

  const saveDraftAnnotation = async () => {
    const store = useIncidentStore.getState();
    const { mode, draftPoints, supersedesId } = store.mapTool;
    const label = draftLabel.trim();
    if (!label || draftPoints.length === 0) return;

    if (mode === 'pin' || mode === 'staging_point') {
      await store.createAnnotation({
        kind: mode,
        label,
        geometry: { type: 'Point', coordinates: draftPoints[0] },
        supersedesId,
      });
    } else if (mode === 'no_go_line' && draftPoints.length >= 2) {
      await store.createAnnotation({
        kind: 'no_go_line',
        label,
        geometry: { type: 'LineString', coordinates: draftPoints },
        supersedesId,
      });
    } else if ((mode === 'hazard_zone' || mode === 'search_sector') && draftPoints.length >= 3) {
      await store.createAnnotation({
        kind: mode,
        label,
        assignedTeam: draftTeam || undefined,
        geometry: { type: 'Polygon', coordinates: draftPoints },
        supersedesId,
      });
    } else {
      return;
    }

    setDraftLabel('');
    setDraftTeam('');
    store.setMapToolMode('select');
  };

  const handleEndIncident = async () => {
    if (!session || !incident || actionBusy) return;
    setActionBusy(true);
    setActionError(null);
    try {
      const authToken = session.ownerToken ?? session.participantToken;
      const res = await apiFetch<{ incident: IncidentStateBundle['incident']; reviewToken: string }>(
        `/api/incidents/${encodeURIComponent(incident.id)}/close`,
        { method: 'POST', token: authToken },
      );
      setShowEndConfirm(false);
      useIncidentStore.getState().markClosed(res.incident);
      navigate(`/review/${incident.id}?token=${encodeURIComponent(res.reviewToken)}`);
    } catch (err) {
      setActionError((err as Error).message || 'Could not end incident');
    } finally {
      setActionBusy(false);
    }
  };

  const handleHandover = async (targetParticipantId: string) => {
    if (!session || !incident || actionBusy) return;
    setActionBusy(true);
    setActionError(null);
    try {
      const authToken = session.ownerToken ?? session.participantToken;
      await apiFetch(`/api/incidents/${encodeURIComponent(incident.id)}/handover`, {
        method: 'POST',
        token: authToken,
        body: { targetParticipantId },
      });
      setShowHandover(false);
    } catch (err) {
      setActionError((err as Error).message || 'Could not transfer lead');
    } finally {
      setActionBusy(false);
    }
  };

  const handleFocusContext = useCallback((ref: ContextRef) => {
    if (ref.coordinates) useIncidentStore.getState().focusCoordinates(ref.coordinates);
    if (ref.deviceId) useTelemetryStore.getState().select(ref.deviceId);
  }, []);

  const urgentOrdersInfo = useMemo(() => {
    const allUrgent = messages.filter((m) => m.priority === 'urgent_order');
    const unackedForSelf = allUrgent.filter(
      (m) => m.sender.id !== selfParticipantId && (!selfParticipantId || !m.ackedBy.includes(selfParticipantId)),
    );
    // Display oldest unacknowledged order first so a second order never hides an unacked first order.
    if (unackedForSelf.length > 0) {
      return { order: unackedForSelf[0], unackedCount: unackedForSelf.length };
    }
    return { order: allUrgent.length > 0 ? allUrgent[allUrgent.length - 1] : null, unackedCount: 0 };
  }, [messages, selfParticipantId]);

  const joinUrl =
    typeof window !== 'undefined' && session?.joinToken
      ? `${window.location.origin}/join/${session.joinToken}`
      : '';

  const reviewUrl = incident
    ? `/review/${incident.id}${session?.reviewToken ? `?token=${encodeURIComponent(session.reviewToken)}` : ''}`
    : '/';

  if (loadError) {
    return (
      <div className="join-shell">
        <div className="join-card">
          <h1 className="join-title">Incident access unavailable</h1>
          <p className="join-sub">{loadError}</p>
          <Link to="/" className="btn btn-primary" style={{ textAlign: 'center', textDecoration: 'none' }}>
            Return to cockpit
          </Link>
        </div>
      </div>
    );
  }

  if (closedNotice && incident?.status === 'closed') {
    return (
      <div className="join-shell">
        <div className="join-card">
          <div>
            <h1 className="join-title">Incident closed</h1>
            <p className="join-sub">{incident.title} has ended. Live coordination and telemetry access are closed.</p>
          </div>
          <Link to={reviewUrl} className="btn btn-primary" style={{ textAlign: 'center', textDecoration: 'none' }}>
            Open post-incident record
          </Link>
        </div>
      </div>
    );
  }

  if (!incident) {
    return (
      <div className="join-shell">
        <div className="muted">Loading situation room…</div>
      </div>
    );
  }

  const tools: Array<{ mode: MapToolMode; label: string; icon: JSX.Element }> = [
    { mode: 'select', label: 'Select', icon: <IconCrosshair size={14} /> },
    { mode: 'pin', label: 'Mark hazard or point', icon: <IconMapPin size={14} /> },
    { mode: 'no_go_line', label: 'Draw no-go line', icon: <IconSlashLine size={14} /> },
    { mode: 'hazard_zone', label: 'Draw zone', icon: <IconPolygon size={14} /> },
    { mode: 'search_sector', label: 'Search sector', icon: <IconPolygon size={14} /> },
    { mode: 'staging_point', label: 'Staging point', icon: <IconMapPin size={14} /> },
    { mode: 'set_my_position', label: 'Set my position', icon: <IconRadio size={14} /> },
    { mode: 'request_drone', label: 'Request drone view', icon: <IconDrone size={14} /> },
  ];

  const minPoints =
    mapTool.mode === 'no_go_line' ? 2 : mapTool.mode === 'hazard_zone' || mapTool.mode === 'search_sector' ? 3 : 1;

  const activeZones = annotations.filter(
    (a) => a.status === 'active' && (a.kind === 'hazard_zone' || a.kind === 'no_go_line' || a.kind === 'search_sector'),
  );

  const draftCard =
    mapTool.mode !== 'select' && mapTool.mode !== 'set_my_position' && mapTool.mode !== 'request_drone' ? (
      <div className="map-draft-card">
        <div style={{ fontSize: 12, fontWeight: 600 }}>
          {mapTool.draftPoints.length === 0
            ? 'Tap map to place point'
            : `${mapTool.draftPoints.length} point${mapTool.draftPoints.length === 1 ? '' : 's'} placed`}
        </div>
        <input
          type="text"
          className="field-input"
          aria-label="Annotation label"
          placeholder="Label (for example: North boundary)"
          data-testid="map-draft-label"
          value={draftLabel}
          onChange={(e) => setDraftLabel(e.target.value)}
        />
        {(mapTool.mode === 'hazard_zone' || mapTool.mode === 'search_sector' || mapTool.mode === 'no_go_line') && activeZones.length > 0 && (
          <select
            className="field-select"
            aria-label="Supersede existing boundary"
            data-testid="map-draft-supersede"
            value={mapTool.supersedesId ?? ''}
            onChange={(e) => useIncidentStore.getState().setSupersedesId(e.target.value || undefined)}
          >
            <option value="">Create new boundary</option>
            {activeZones.map((z) => (
              <option key={z.id} value={z.id}>
                Update: {z.label} (v{z.version})
              </option>
            ))}
          </select>
        )}
        {(mapTool.mode === 'hazard_zone' || mapTool.mode === 'search_sector') && (
          <select className="field-select" aria-label="Assigned team" value={draftTeam} onChange={(e) => setDraftTeam(e.target.value as AgencyRole | '')}>
            <option value="">No assigned team</option>
            <option value="fire">Fire Dept</option>
            <option value="hazmat">Hazmat / Utility</option>
            <option value="police">Police</option>
            <option value="paramedics">Paramedics</option>
          </select>
        )}
        <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
          {mapTool.draftPoints.length > 0 && (
            <button type="button" className="btn btn-small" onClick={() => useIncidentStore.getState().popDraftPoint()}>
              Undo point
            </button>
          )}
          <button type="button" className="btn btn-small" onClick={() => useIncidentStore.getState().setMapToolMode('select')}>
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-primary btn-small"
            data-testid="map-draft-save"
            disabled={mapTool.draftPoints.length < minPoints || !draftLabel.trim()}
            onClick={() => void saveDraftAnnotation()}
          >
            Save
          </button>
        </div>
      </div>
    ) : null;

  const dataSaverHint =
    highLagDetected && !lowBandwidthMode && !dismissedDataSaverHint ? (
      <div
        style={{
          padding: '6px 12px',
          background: 'var(--bg-level-2)',
          borderBottom: '1px solid var(--caution-30)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          fontSize: 12,
        }}
      >
        <span style={{ color: 'var(--caution-30)' }}>High network delay detected — enable Data saver to keep map and messages responsive</span>
        <div style={{ display: 'flex', gap: 6 }}>
          <button
            type="button"
            className="btn btn-small"
            onClick={() => useIncidentStore.getState().setLowBandwidthMode(true)}
          >
            Enable Data saver
          </button>
          <button type="button" className="btn-ghost" onClick={() => setDismissedDataSaverHint(true)}>
            Dismiss
          </button>
        </div>
      </div>
    ) : null;

  const catchupPill =
    pendingSitrep && !sitrep ? (
      <div
        style={{
          padding: '6px 12px',
          background: 'var(--bg-level-2)',
          borderBottom: '1px solid var(--outline-primary)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          fontSize: 12,
        }}
      >
        <button
          type="button"
          className="topbar-btn"
          style={{ minHeight: 36 }}
          onClick={() => {
            useIncidentStore.getState().setSitrep(pendingSitrep);
            setPendingSitrep(null);
          }}
        >
          Catch-up brief available
        </button>
        <button type="button" className="btn-ghost" onClick={() => setPendingSitrep(null)} aria-label="Dismiss catch-up brief">
          Dismiss
        </button>
      </div>
    ) : null;

  const commsElement = (
    <CommsPanel
      messages={messages}
      observations={observations}
      droneRequests={droneRequests}
      participants={participants}
      selfParticipantId={selfParticipantId}
      queuedMessageIds={queuedMessageIds}
      incidentLocation={incident.location}
      isOwner={isOwner}
      fieldMode={isFieldMode}
      directTarget={directTarget}
      pendingFrameData={pendingFrame}
      onClearPendingFrame={() => setPendingFrame(null)}
      requestedTab={requestedCommsTab}
      onSendMessage={(input) => useIncidentStore.getState().sendMessage(input)}
      onAckMessage={(msgId) => void useIncidentStore.getState().ackMessage(msgId)}
      onCreateObservation={(input) => useIncidentStore.getState().createObservation(input)}
      onCreateDroneRequest={(input) => useIncidentStore.getState().createDroneRequest(input)}
      onUpdateDroneRequest={(reqId, status, dId) => void useIncidentStore.getState().updateDroneRequest(reqId, status, dId)}
      onFocusContext={handleFocusContext}
    />
  );

  const modals = (
    <>
      <SitRepModal digest={sitrep} onClose={() => useIncidentStore.getState().setSitrep(null)} />

      {showInvite && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          onClick={(e) => {
            if (e.target === e.currentTarget) setShowInvite(false);
          }}
        >
          <div className="modal-card">
            <div className="modal-header">
              <h3>Invite external responders</h3>
              <button type="button" className="btn-ghost" onClick={() => setShowInvite(false)} aria-label="Close">
                <IconX size={16} />
              </button>
            </div>
            <div className="field-group">
              <label htmlFor="invite-join-url-input">Join link</label>
              <input
                id="invite-join-url-input"
                type="text"
                readOnly
                className="field-input mono"
                data-testid={TESTIDS.inviteJoinUrl}
                value={joinUrl || 'Join link is held by the incident lead'}
              />
            </div>
            <div className="muted" style={{ fontSize: 12 }}>
              Access covers only this incident while active
            </div>
            <div className="modal-actions">
              <button type="button" className="btn" onClick={() => setShowInvite(false)}>
                Close
              </button>
              {joinUrl && (
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => {
                    void navigator.clipboard?.writeText(joinUrl);
                    setCopiedLink(true);
                    setTimeout(() => setCopiedLink(false), 1800);
                  }}
                >
                  <IconCopy size={14} /> {copiedLink ? 'Copied' : 'Copy join link'}
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {showHandover && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          onClick={(e) => {
            if (e.target === e.currentTarget) setShowHandover(false);
          }}
        >
          <div className="modal-card">
            <div className="modal-header">
              <h3>Transfer incident lead</h3>
              <button type="button" className="btn-ghost" onClick={() => setShowHandover(false)} aria-label="Close">
                <IconX size={16} />
              </button>
            </div>
            {actionError && <div style={{ color: 'var(--error-50)', fontSize: 12 }}>{actionError}</div>}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {participants
                .filter((p) => p.leftAt === null && p.id !== selfParticipantId)
                .map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    disabled={actionBusy}
                    className="choice-pill"
                    style={{ justifyContent: 'space-between' }}
                    onClick={() => void handleHandover(p.id)}
                  >
                    <span>{p.name}</span>
                    <span className="muted">{p.connected ? 'Online' : 'Offline'}</span>
                  </button>
                ))}
            </div>
          </div>
        </div>
      )}

      {showEndConfirm && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          onClick={(e) => {
            if (e.target === e.currentTarget) setShowEndConfirm(false);
          }}
        >
          <div className="modal-card">
            <div className="modal-header">
              <h3>End live incident for all external participants</h3>
              <button type="button" className="btn-ghost" onClick={() => setShowEndConfirm(false)} aria-label="Close">
                <IconX size={16} />
              </button>
            </div>
            <div className="muted" style={{ fontSize: 13 }}>
              Ending the incident revokes external live links and locks the timeline into a read-only post-incident record.
            </div>
            {actionError && <div style={{ color: 'var(--error-50)', fontSize: 12 }}>{actionError}</div>}
            <div className="modal-actions">
              <button type="button" className="btn" onClick={() => setShowEndConfirm(false)}>
                Cancel
              </button>
              <button
                type="button"
                disabled={actionBusy}
                className="btn btn-danger"
                data-testid={TESTIDS.endIncidentConfirmBtn}
                onClick={() => void handleEndIncident()}
              >
                {actionBusy ? 'Ending…' : 'End incident'}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );

  // Mobile Field Layout
  if (isFieldMode) {
    return (
      <div className="field-shell">
        <IncidentTopBar
          incident={incident}
          now={now}
          participants={participants}
          isOwner={isOwner}
          desktopLayoutMode={desktopLayoutMode}
          onLayoutChange={(m) => useIncidentStore.getState().setDesktopLayoutMode(m)}
          viewModeOverride={viewModeOverride}
          onViewModeOverride={setViewModeOverride}
          lowBandwidthMode={lowBandwidthMode}
          onToggleLowBandwidth={() => useIncidentStore.getState().setLowBandwidthMode(!lowBandwidthMode)}
          onOpenSitrep={openSitrep}
          onOpenInvite={() => setShowInvite(true)}
          onOpenHandover={() => {
            setActionError(null);
            setShowHandover(true);
          }}
          onOpenEndConfirm={() => {
            setActionError(null);
            setShowEndConfirm(true);
          }}
          compact
        />

        {dataSaverHint}
        {catchupPill}

        {!viewerConnected && (
          <div style={{ padding: '4px 12px', background: 'var(--bg-level-2)', borderBottom: '1px solid var(--outline-primary)', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <FreshnessPill state="disconnected" detail="Reconnecting" />
            <span className="muted" style={{ fontSize: 11 }}>Offline actions queue automatically</span>
          </div>
        )}

        {urgentOrdersInfo.order && (
          <FlashOrderBanner
            order={urgentOrdersInfo.order}
            unackedCount={urgentOrdersInfo.unackedCount}
            participants={participants}
            selfParticipantId={selfParticipantId}
            onAck={(msgId) => void useIncidentStore.getState().ackMessage(msgId)}
            mobile
          />
        )}

        <div className="field-stage">
          <Suspense fallback={<div className="map-loading">Loading map…</div>}>
            <CesiumMap showIncidentLayers onMapClick={handleMapClick} focusLocation={pendingMapFocus} />
          </Suspense>

          {mobileActiveTab === 'map' && draftCard && (
            <div style={{ position: 'absolute', left: 12, right: 12, bottom: 12, zIndex: 12 }}>
              <div style={{ maxWidth: 340, margin: '0 auto' }}>{draftCard}</div>
            </div>
          )}

          {mobileActiveTab === 'video' && (
            <div className="field-sheet" style={{ padding: 8 }}>
              <VideoTile onCaptureFrame={(dataUrl, deviceId) => setPendingFrame({ dataUrl, deviceId })} />
            </div>
          )}
          {mobileActiveTab === 'comms' && <div className="field-sheet">{commsElement}</div>}
          {mobileActiveTab === 'drones' && (
            <div className="field-sheet" style={{ padding: 8 }}>
              <DroneInspectorPanel now={now} viewerConnected={viewerConnected} allowedDroneIds={incident.assignedDroneIds} />
            </div>
          )}
          {mobileActiveTab === 'people' && (
            <div className="field-sheet" style={{ padding: 8 }}>
              <RosterPanel
                participants={participants}
                selfParticipantId={selfParticipantId}
                now={now}
                viewerConnected={viewerConnected}
                onPanTo={(pt) => {
                  useIncidentStore.getState().focusCoordinates(pt);
                  useIncidentStore.getState().setMobileActiveTab('map');
                }}
                onDirectMessage={(p) => {
                  setDirectTarget(p);
                  useIncidentStore.getState().setMobileActiveTab('comms');
                }}
              />
            </div>
          )}
        </div>

        {mobileActiveTab === 'map' && (
          <div className="field-macro-strip">
            <button
              type="button"
              className="field-macro-btn"
              onClick={() => {
                useIncidentStore.getState().setMobileActiveTab('map');
                useIncidentStore.getState().setMapToolMode('pin');
              }}
            >
              <IconShieldAlert size={16} />
              <span>Mark hazard</span>
            </button>
            <button
              type="button"
              className="field-macro-btn"
              onClick={() => {
                useIncidentStore.getState().setMobileActiveTab('map');
                useIncidentStore.getState().setMapToolMode('request_drone');
              }}
            >
              <IconDrone size={16} />
              <span>Ask drone</span>
            </button>
            <button
              type="button"
              className="field-macro-btn"
              onClick={() => {
                setRequestedCommsTab({ tab: 'observations', seq: Date.now() });
                useIncidentStore.getState().setMobileActiveTab('comms');
              }}
            >
              <IconCameraCapture size={16} />
              <span>Share photo</span>
            </button>
            <button
              type="button"
              className="field-macro-btn"
              onClick={() => {
                useIncidentStore.getState().setMobileActiveTab('map');
                useIncidentStore.getState().setMapToolMode('set_my_position');
              }}
            >
              <IconCrosshair size={16} />
              <span>My position</span>
            </button>
          </div>
        )}

        <nav className="field-bottom-nav" aria-label="Incident tabs">
          {(
            [
              { id: 'map', label: 'Map', icon: <IconMapPin size={16} /> },
              { id: 'video', label: 'Video', icon: <IconVideo size={16} /> },
              { id: 'comms', label: 'Comms', icon: <IconRadio size={16} /> },
              { id: 'drones', label: 'Drones', icon: <IconDrone size={16} /> },
              { id: 'people', label: 'Team', icon: <IconUsers size={16} /> },
            ] as const
          ).map((t) => (
            <button
              key={t.id}
              type="button"
              className={`field-nav-btn ${mobileActiveTab === t.id ? 'active' : ''}`}
              onClick={() => useIncidentStore.getState().setMobileActiveTab(t.id)}
            >
              {t.icon}
              <span>{t.label}</span>
            </button>
          ))}
        </nav>
        {modals}
      </div>
    );
  }

  // Desktop Command Layout
  return (
    <div className="incident-shell">
      <IncidentTopBar
        incident={incident}
        now={now}
        participants={participants}
        isOwner={isOwner}
        desktopLayoutMode={desktopLayoutMode}
        onLayoutChange={(m) => useIncidentStore.getState().setDesktopLayoutMode(m)}
        viewModeOverride={viewModeOverride}
        onViewModeOverride={setViewModeOverride}
        lowBandwidthMode={lowBandwidthMode}
        onToggleLowBandwidth={() => useIncidentStore.getState().setLowBandwidthMode(!lowBandwidthMode)}
        onOpenSitrep={openSitrep}
        onOpenInvite={() => setShowInvite(true)}
        onOpenHandover={() => {
          setActionError(null);
          setShowHandover(true);
        }}
        onOpenEndConfirm={() => {
          setActionError(null);
          setShowEndConfirm(true);
        }}
      />

      {dataSaverHint}
      {catchupPill}

      {urgentOrdersInfo.order && (
        <FlashOrderBanner
          order={urgentOrdersInfo.order}
          unackedCount={urgentOrdersInfo.unackedCount}
          participants={participants}
          selfParticipantId={selfParticipantId}
          onAck={(msgId) => void useIncidentStore.getState().ackMessage(msgId)}
        />
      )}

      <div className="incident-workspace">
        <aside className="incident-rail-left">
          <DroneInspectorPanel now={now} viewerConnected={viewerConnected} allowedDroneIds={incident.assignedDroneIds} />
          <RosterPanel
            participants={participants}
            selfParticipantId={selfParticipantId}
            now={now}
            viewerConnected={viewerConnected}
            onPanTo={(pt) => useIncidentStore.getState().focusCoordinates(pt)}
            onDirectMessage={(p) => setDirectTarget(p)}
          />
        </aside>

        <main className={`incident-stage layout-${desktopLayoutMode}`}>
          <div className="stage-map">
            <Suspense fallback={<div className="map-loading">Loading map…</div>}>
              <CesiumMap showIncidentLayers onMapClick={handleMapClick} focusLocation={pendingMapFocus} />
            </Suspense>

            <div className="map-toolbar" data-testid={TESTIDS.mapToolBar}>
              <div className="map-tool-row">
                {tools.map((t) => (
                  <button
                    key={t.mode}
                    type="button"
                    data-testid={`map-tool-${t.mode}`}
                    className={`map-tool-btn ${mapTool.mode === t.mode ? 'active' : ''}`}
                    onClick={() => useIncidentStore.getState().setMapToolMode(t.mode)}
                  >
                    {t.icon}
                    <span>{t.label}</span>
                  </button>
                ))}
              </div>

              {draftCard}
            </div>
          </div>

          <div className="stage-video">
            <VideoTile onCaptureFrame={(dataUrl, deviceId) => setPendingFrame({ dataUrl, deviceId })} />
          </div>
        </main>

        <div className="incident-rail-right">{commsElement}</div>
      </div>

      {modals}
    </div>
  );
}
