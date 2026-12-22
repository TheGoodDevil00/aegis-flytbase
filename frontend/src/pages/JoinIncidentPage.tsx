import { useEffect, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import {
  AGENCY_LABELS,
  type AgencyRole,
  type BugId,
  type GeoPoint,
  type IncidentRecord,
  type Participant,
} from '@cockpit/protocol';
import { ApiError, apiFetch, onRuntimeFlagsHeader } from '../api/client';
import { saveIncidentSession, useIncidentStore } from '../store/incident.store';
import { TESTIDS } from '../testids';
import { JOIN_LOCATION_PRESETS } from '../utils/geo';

interface JoinMetadata {
  incidentId: string;
  title: string;
  summary: string;
  severity: 'moderate' | 'major' | 'critical';
  status: 'active' | 'closed';
  startedAt: number;
  location: GeoPoint;
}

const AGENCY_ORDER: AgencyRole[] = ['fire', 'police', 'paramedics', 'hazmat', 'security', 'drone_ops', 'command'];

function getJoinKey(joinToken: string): string {
  const key = `aegis:joinkey:${joinToken}`;
  try {
    const existing = sessionStorage.getItem(key);
    if (existing) return existing;
    const fresh =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `jk-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    sessionStorage.setItem(key, fresh);
    return fresh;
  } catch {
    return `jk-${Date.now()}`;
  }
}

export function JoinIncidentPage() {
  const { joinToken = '' } = useParams();
  const navigate = useNavigate();
  const [meta, setMeta] = useState<JoinMetadata | null>(null);
  const [closed, setClosed] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [name, setName] = useState('');
  const [role, setRole] = useState<AgencyRole>('fire');
  const [presetId, setPresetId] = useState<string>('main_gate');
  const [deviceCoords, setDeviceCoords] = useState<GeoPoint | null>(null);
  const [gpsStatus, setGpsStatus] = useState<string | null>(null);
  const [gpsError, setGpsError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [flags, setFlags] = useState<BugId[]>([]);

  const inFlightRef = useRef(false);

  useEffect(() => {
    const unsub = onRuntimeFlagsHeader((next) => {
      setFlags(next);
      useIncidentStore.getState().setRuntimeFlags(next);
    });
    apiFetch<JoinMetadata>(`/api/incidents/join/${encodeURIComponent(joinToken)}`)
      .then((res) => {
        setMeta(res);
      })
      .catch((err) => {
        if (err instanceof ApiError && err.status === 410) setClosed(true);
        else setLoadError((err as Error).message);
      });
    return unsub;
  }, [joinToken]);

  const doubleJoinBug = flags.includes('BUG-L1-DOUBLE-JOIN');

  const handleUseDeviceGps = () => {
    setGpsError(null);
    if (typeof navigator === 'undefined' || !navigator.geolocation) {
      setGpsError('Device location is unavailable in this browser');
      return;
    }
    setGpsStatus('Locating device…');
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const coords: GeoPoint = { latitude: pos.coords.latitude, longitude: pos.coords.longitude };
        setDeviceCoords(coords);
        setGpsStatus(`GPS acquired: ${coords.latitude.toFixed(5)}, ${coords.longitude.toFixed(5)}`);
      },
      (err) => {
        setGpsStatus(null);
        setGpsError(err.message || 'Location permission denied — using site preset');
      },
      { enableHighAccuracy: true, timeout: 8000 },
    );
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) {
      setSubmitError('Please enter your name');
      return;
    }

    if (!doubleJoinBug) {
      if (inFlightRef.current) return;
      inFlightRef.current = true;
      setSubmitting(true);
    }

    setSubmitError(null);
    const preset = JOIN_LOCATION_PRESETS.find((p) => p.id === presetId);
    const deviceMode = typeof window !== 'undefined' && window.innerWidth <= 900 ? 'field' : 'command';

    try {
      const res = await apiFetch<{
        incident: IncidentRecord;
        participant: Participant;
        participantToken: string;
        reviewToken: string | null;
      }>(`/api/incidents/join/${encodeURIComponent(joinToken)}`, {
        method: 'POST',
        body: {
          name: trimmed,
          role,
          deviceMode,
          clientJoinKey: doubleJoinBug ? undefined : getJoinKey(joinToken),
          location: deviceCoords ?? preset?.coords ?? undefined,
        },
      });

      if (doubleJoinBug) {
        await new Promise((r) => setTimeout(r, 180));
      }

      saveIncidentSession({
        incidentId: res.incident.id,
        participantToken: res.participantToken,
        reviewToken: res.reviewToken ?? undefined,
        participantId: res.participant.id,
        joinToken,
      });
      navigate(`/incidents/${res.incident.id}`, { replace: true });
    } catch (err) {
      inFlightRef.current = false;
      setSubmitting(false);
      if (err instanceof ApiError && err.status === 410) setClosed(true);
      else setSubmitError((err as Error).message);
    }
  };

  if (closed) {
    return (
      <div className="join-shell">
        <div className="join-card">
          <div>
            <h1 className="join-title">This incident has ended</h1>
            <p className="join-sub">Live access is closed and no further updates are accepted.</p>
          </div>
        </div>
      </div>
    );
  }

  if (loadError) {
    return (
      <div className="join-shell">
        <div className="join-card">
          <div>
            <h1 className="join-title">Invite link unavailable</h1>
            <p className="join-sub">{loadError}</p>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="join-shell">
      <form className="join-card" onSubmit={handleSubmit}>
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
            <span className={`severity-dot severity-${meta?.severity ?? 'critical'}`} />
            <span className="muted" style={{ fontSize: 12 }}>
              Join live incident
            </span>
          </div>
          <h1 className="join-title">{meta?.title ?? 'Loading incident…'}</h1>
          {meta?.summary && <p className="join-sub">{meta.summary}</p>}
        </div>

        <div className="field-group">
          <label htmlFor="join-name">Your name</label>
          <input
            id="join-name"
            type="text"
            className="field-input"
            style={{ minHeight: 44 }}
            placeholder="Capt. Rao"
            data-testid={TESTIDS.joinNameInput}
            value={name}
            onChange={(e) => setName(e.target.value)}
            autoFocus
          />
        </div>

        <div className="field-group">
          <label>Team or agency</label>
          <div className="chip-grid" data-testid={TESTIDS.joinRoleSelect}>
            {AGENCY_ORDER.map((r) => (
              <button
                key={r}
                type="button"
                className={`choice-pill ${role === r ? 'active' : ''}`}
                style={{ minHeight: 40 }}
                data-role={r}
                onClick={() => setRole(r)}
              >
                {AGENCY_LABELS[r]}
              </button>
            ))}
          </div>
        </div>

        <div className="field-group">
          <label htmlFor="join-loc">Initial position</label>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <select
              id="join-loc"
              className="field-select"
              style={{ minHeight: 44, flex: 1 }}
              data-testid={TESTIDS.joinLocationPreset}
              value={presetId}
              onChange={(e) => {
                setPresetId(e.target.value);
                setDeviceCoords(null);
                setGpsStatus(null);
                setGpsError(null);
              }}
            >
              {JOIN_LOCATION_PRESETS.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}
                </option>
              ))}
            </select>
            <button type="button" className="btn btn-small" style={{ minHeight: 44, whiteSpace: 'nowrap' }} onClick={handleUseDeviceGps}>
              Use device GPS
            </button>
          </div>
          {gpsStatus && <div className="muted mono" style={{ fontSize: 11 }}>{gpsStatus}</div>}
          {gpsError && <div style={{ color: 'var(--caution-30)', fontSize: 11 }}>{gpsError}</div>}
        </div>

        {submitError && <div style={{ color: 'var(--error-50)', fontSize: 12 }}>{submitError}</div>}

        <button
          type="submit"
          className="btn btn-primary join-submit"
          disabled={!meta || (!doubleJoinBug && submitting)}
          data-testid={TESTIDS.joinSubmitBtn}
        >
          {submitting ? 'Entering…' : 'Enter incident'}
        </button>

        <div className="muted" style={{ fontSize: 11, textAlign: 'center' }}>
          Access covers only this incident while active
        </div>
      </form>
    </div>
  );
}
