import { AGENCY_LABELS, evaluateFreshness, type AgencyRole, type GeoPoint, type Participant } from '@cockpit/protocol';
import { TESTIDS } from '../testids';
import { formatFreshnessDetail } from '../utils/freshness';
import { FreshnessPill } from './FreshnessPill';
import { IconCrosshair, IconSend } from './Icons';

const AGENCY_COLOR: Record<AgencyRole, string> = {
  drone_ops: 'var(--agency-ops)',
  fire: 'var(--agency-fire)',
  police: 'var(--agency-police)',
  paramedics: 'var(--agency-paramedics)',
  hazmat: 'var(--agency-hazmat)',
  security: 'var(--agency-security)',
  command: 'var(--agency-command)',
};

export interface RosterPanelProps {
  participants: Participant[];
  selfParticipantId: string | null;
  now: number;
  viewerConnected: boolean;
  onPanTo: (pt: GeoPoint) => void;
  onDirectMessage: (p: Participant) => void;
}

export function RosterPanel({
  participants,
  selfParticipantId,
  now,
  viewerConnected,
  onPanTo,
  onDirectMessage,
}: RosterPanelProps) {
  const activeList = participants.filter((p) => p.leftAt === null);

  return (
    <section className="panel" data-testid={TESTIDS.rosterPanel}>
      <h2 className="panel-title">
        <span>Active responders</span>
        <span className="pill tabular">{activeList.length}</span>
      </h2>
      <div className="roster-list">
        {activeList.map((p) => {
          const freshness = evaluateFreshness({
            now,
            viewerConnected,
            available: p.location !== null,
            sourceConnected: p.connected,
            lastReceivedAt: p.locationUpdatedAt,
            kind: 'participant',
          });
          const detail = formatFreshnessDetail(freshness, p.locationUpdatedAt, now);

          return (
            <div key={p.id} className={`roster-item ${p.connected ? '' : 'offline'}`} data-testid={`roster-item-${p.id}`}>
              <div className="roster-main">
                <div className="roster-name">
                  <span className="agency-dot" style={{ background: AGENCY_COLOR[p.role] }} />
                  <span>{p.name}</span>
                  {p.isOwner && <span className="pill">Lead</span>}
                  {p.stationaryAlert && <span className="stationary-badge">Stationary</span>}
                </div>
                <div className="roster-meta">
                  <span>{AGENCY_LABELS[p.role]}</span>
                  <FreshnessPill state={p.connected ? freshness : 'disconnected'} detail={detail} />
                </div>
              </div>
              <div style={{ display: 'flex', gap: 4 }}>
                {p.location && (
                  <button
                    type="button"
                    className="btn-ghost icon-target-btn"
                    title="Center on responder"
                    aria-label={`Center on ${p.name}`}
                    onClick={() => onPanTo(p.location!)}
                  >
                    <IconCrosshair size={14} />
                  </button>
                )}
                {p.id !== selfParticipantId && (
                  <button
                    type="button"
                    className="btn-ghost icon-target-btn"
                    title="Direct message"
                    aria-label={`Direct message ${p.name}`}
                    onClick={() => onDirectMessage(p)}
                  >
                    <IconSend size={14} />
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
