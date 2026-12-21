import { Suspense, lazy, useEffect, useMemo, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import type { AuditEventType, IncidentReviewBundle } from '@cockpit/protocol';
import { apiFetch } from '../api/client';
import { loadIncidentSession } from '../store/incident.store';
import { TESTIDS } from '../testids';
import { formatElapsedHms } from '../utils/freshness';
import { IconPause, IconPlay } from '../components/Icons';

const CesiumMap = lazy(() => import('../components/CesiumMap').then((m) => ({ default: m.CesiumMap })));

type FilterKey = 'all' | 'orders' | 'spatial' | 'comms' | 'drones' | 'people';

const FILTER_MAP: Record<FilterKey, AuditEventType[] | null> = {
  all: null,
  orders: ['message.acknowledged'],
  spatial: ['annotation.created', 'annotation.superseded', 'annotation.resolved', 'observation.shared'],
  comms: ['message.sent', 'observation.shared'],
  drones: ['drone.state_changed', 'drone.alert', 'drone_request.created', 'drone_request.updated'],
  people: ['participant.joined', 'participant.left', 'participant.connected', 'participant.disconnected', 'participant.stationary_alert'],
};

export function IncidentReviewPage() {
  const { incidentId = '' } = useParams();
  const [searchParams] = useSearchParams();
  const [bundle, setBundle] = useState<IncidentReviewBundle | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [scrubTime, setScrubTime] = useState<number>(0);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState<1 | 4 | 10>(1);
  const [filter, setFilter] = useState<FilterKey>('all');
  const [search, setSearch] = useState('');

  useEffect(() => {
    const queryToken = searchParams.get('token');
    const saved = loadIncidentSession(incidentId);
    const token = queryToken || saved?.reviewToken || saved?.participantToken || saved?.ownerToken || '';
    const qs = queryToken ? `?token=${encodeURIComponent(queryToken)}` : '';

    apiFetch<IncidentReviewBundle>(`/api/incidents/${encodeURIComponent(incidentId)}/review${qs}`, {
      token: queryToken ? undefined : token,
    })
      .then((res) => {
        setBundle(res);
        setScrubTime(res.incident.endedAt ?? Date.now());
      })
      .catch((err) => setError((err as Error).message));
  }, [incidentId, searchParams]);

  const startTs = bundle?.incident.startedAt ?? 0;
  const endTs = bundle?.incident.endedAt ?? (bundle?.timeline[bundle.timeline.length - 1]?.timestamp ?? startTs + 1000);

  useEffect(() => {
    if (!playing || !bundle) return;
    const id = setInterval(() => {
      setScrubTime((t) => {
        const next = t + 1000 * speed;
        if (next >= endTs) {
          setPlaying(false);
          return endTs;
        }
        return next;
      });
    }, 1000);
    return () => clearInterval(id);
  }, [playing, speed, endTs, bundle]);

  const nearestKeyframe = useMemo(() => {
    if (!bundle || bundle.keyframes.length === 0) return null;
    let best = bundle.keyframes[0];
    for (const kf of bundle.keyframes) {
      if (kf.timestamp <= scrubTime) best = kf;
      else break;
    }
    return best;
  }, [bundle, scrubTime]);

  const visibleAnnotations = useMemo(() => {
    if (!bundle) return [];
    const supersededAtScrub = new Set(
      bundle.annotations
        .filter((a) => a.supersedesId && a.createdAt <= scrubTime)
        .map((a) => a.supersedesId!),
    );
    return bundle.annotations
      .filter(
        (a) =>
          a.createdAt <= scrubTime &&
          !supersededAtScrub.has(a.id) &&
          !(a.status === 'resolved' && a.updatedAt <= scrubTime),
      )
      .map((a) => ({ ...a, status: 'active' as const }));
  }, [bundle, scrubTime]);

  const filteredTimeline = useMemo(() => {
    if (!bundle) return [];
    const allowed = FILTER_MAP[filter];
    const q = search.trim().toLowerCase();
    return bundle.timeline.filter((evt) => {
      if (allowed && !allowed.includes(evt.type)) {
        if (!(filter === 'orders' && evt.type === 'message.sent' && evt.payload.priority === 'urgent_order')) {
          return false;
        }
      }
      if (q && !evt.summary.toLowerCase().includes(q) && !evt.actor.name.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [bundle, filter, search]);

  const exportReport = () => {
    if (!bundle) return;
    const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `incident-${bundle.incident.id}-report.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  if (error) {
    return (
      <div className="join-shell">
        <div className="join-card">
          <h1 className="join-title">Post-incident record unavailable</h1>
          <p className="join-sub">{error}</p>
          <Link to="/" className="btn btn-primary" style={{ textAlign: 'center', textDecoration: 'none' }}>
            Return to cockpit
          </Link>
        </div>
      </div>
    );
  }

  if (!bundle) {
    return (
      <div className="join-shell">
        <div className="muted">Loading post-incident record…</div>
      </div>
    );
  }

  return (
    <div className="review-shell" data-testid={TESTIDS.reviewPage}>
      <header className="incident-topbar">
        <div className="topbar-left">
          <Link to="/" className="topbar-btn" style={{ textDecoration: 'none' }}>
            Cockpit
          </Link>
          <span className="incident-title">{bundle.incident.title}</span>
          <span className="fresh-pill fresh-unavailable">
            <span className="fresh-dot" />
            <span>Post-incident record · Read-only</span>
          </span>
        </div>
        <div className="topbar-right">
          <button type="button" className="topbar-btn" data-testid={TESTIDS.reviewExportBtn} onClick={exportReport}>
            Export incident report
          </button>
        </div>
      </header>

      <div className="review-main">
        <div className="review-map-wrap">
          <Suspense fallback={<div className="map-loading">Loading map…</div>}>
            <CesiumMap
              showIncidentLayers
              overrideKeyframe={nearestKeyframe}
              overrideAnnotations={visibleAnnotations}
              overrideParticipants={bundle.participants}
            />
          </Suspense>
        </div>

        <aside className="review-sidebar">
          <div style={{ padding: 10, borderBottom: '1px solid var(--outline-primary)', display: 'flex', flexDirection: 'column', gap: 8 }}>
            <input
              type="text"
              className="field-input"
              placeholder="Search timeline"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            <div className="chip-grid" style={{ gap: 4 }}>
              {(
                [
                  { id: 'all', label: 'All' },
                  { id: 'orders', label: 'Orders & acks' },
                  { id: 'spatial', label: 'Spatial' },
                  { id: 'comms', label: 'Messages' },
                  { id: 'drones', label: 'Drones' },
                  { id: 'people', label: 'People' },
                ] as const
              ).map((chip) => (
                <button
                  key={chip.id}
                  type="button"
                  className={`choice-pill ${filter === chip.id ? 'active' : ''}`}
                  style={{ minHeight: 28, padding: '2px 8px', fontSize: 11 }}
                  onClick={() => setFilter(chip.id)}
                >
                  {chip.label}
                </button>
              ))}
            </div>
          </div>

          <div className="review-timeline" data-testid={TESTIDS.reviewTimelineList}>
            {filteredTimeline.map((evt) => (
              <div
                key={evt.id}
                className={`timeline-row ${evt.timestamp > scrubTime ? 'future' : ''}`}
                data-seq={evt.seq}
                data-event-type={evt.type}
                data-actor={evt.actor.name}
                style={{ cursor: 'pointer' }}
                onClick={() => setScrubTime(evt.timestamp)}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, color: 'var(--text-2)', marginBottom: 2 }}>
                  <span className="mono">
                    #{evt.seq} · {new Date(evt.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
                  </span>
                  <span>{evt.actor.name}</span>
                </div>
                <div style={{ color: 'var(--text-1)' }}>{evt.summary}</div>
              </div>
            ))}
          </div>
        </aside>
      </div>

      <footer className="review-scrubber-bar">
        <button type="button" className="topbar-btn" onClick={() => setPlaying((p) => !p)}>
          {playing ? <IconPause size={14} /> : <IconPlay size={14} />}
          <span>{playing ? 'Pause' : 'Timeline replay'}</span>
        </button>
        <div className="seg-group">
          {([1, 4, 10] as const).map((s) => (
            <button key={s} type="button" className={speed === s ? 'active' : undefined} onClick={() => setSpeed(s)}>
              {s}x
            </button>
          ))}
        </div>
        <span className="mono muted" style={{ fontSize: 12 }}>
          {formatElapsedHms(Math.max(0, Math.floor((scrubTime - startTs) / 1000)))}
        </span>
        <input
          type="range"
          min={startTs}
          max={Math.max(startTs + 1000, endTs)}
          step={1000}
          value={Math.min(Math.max(scrubTime, startTs), Math.max(startTs + 1000, endTs))}
          data-testid={TESTIDS.reviewScrubber}
          onChange={(e) => setScrubTime(Number(e.target.value))}
        />
        <span className="mono muted" style={{ fontSize: 12 }}>
          {formatElapsedHms(Math.max(0, Math.floor((endTs - startTs) / 1000)))}
        </span>
      </footer>
    </div>
  );
}
