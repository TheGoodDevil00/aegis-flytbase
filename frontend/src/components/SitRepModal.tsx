import { useEffect } from 'react';
import { AGENCY_LABELS, type AgencyRole, type SitRepDigest } from '@cockpit/protocol';
import { TESTIDS } from '../testids';
import { formatElapsedHms } from '../utils/freshness';
import { IconX } from './Icons';

export interface SitRepModalProps {
  digest: SitRepDigest | null;
  onClose: () => void;
}

export function SitRepModal({ digest, onClose }: SitRepModalProps) {
  useEffect(() => {
    if (!digest) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [digest, onClose]);

  if (!digest) return null;

  const roleEntries = Object.entries(digest.activeParticipantsByRole) as Array<[AgencyRole, number]>;

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Situation brief"
      data-testid={TESTIDS.sitrepModal}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="modal-card">
        <div className="modal-header">
          <div>
            <h3>Situation brief</h3>
            <div className="muted mono" style={{ fontSize: 12 }}>
              {digest.incident.title} · {formatElapsedHms(digest.elapsedSeconds)} elapsed
            </div>
          </div>
          <button type="button" className="btn-ghost" onClick={onClose} aria-label="Close">
            <IconX size={16} />
          </button>
        </div>

        <div className="field-group">
          <label>Responders connected</label>
          <div className="chip-grid">
            {roleEntries.length === 0 && <span className="muted" style={{ fontSize: 12 }}>No active responders</span>}
            {roleEntries.map(([role, count]) => (
              <span key={role} className="pill tabular">
                {AGENCY_LABELS[role]}: {count}
              </span>
            ))}
            {digest.disconnectedCount > 0 && (
              <span className="pill tabular" style={{ color: 'var(--error-50)', background: 'var(--error-container)' }}>
                Offline: {digest.disconnectedCount}
              </span>
            )}
          </div>
        </div>

        <div className="field-group">
          <label>Active orders ({digest.activeUrgentOrders.length})</label>
          {digest.activeUrgentOrders.length === 0 ? (
            <div className="muted" style={{ fontSize: 12 }}>No active urgent orders</div>
          ) : (
            digest.activeUrgentOrders.map((order) => (
              <div key={order.id} className="msg-card urgent">
                <div className="msg-text">{order.text}</div>
                <div className="muted mono" style={{ fontSize: 11 }}>
                  {order.sender.name} · Acknowledged {order.ackedBy.length}
                </div>
              </div>
            ))
          )}
        </div>

        <div className="field-group">
          <label>Active hazards and boundaries ({digest.activeHazardsAndZones.length})</label>
          {digest.activeHazardsAndZones.length === 0 ? (
            <div className="muted" style={{ fontSize: 12 }}>No active hazards marked</div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              {digest.activeHazardsAndZones.map((a) => (
                <div key={a.id} className="dyn-kv" style={{ background: 'var(--bg-level-2)', padding: '6px 8px', borderRadius: 6 }}>
                  <span style={{ color: 'var(--text-1)' }}>
                    {a.label} {a.version > 1 ? `(v${a.version})` : ''}
                  </span>
                  <span className="muted mono">{a.kind.replace(/_/g, ' ')}</span>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="field-group">
          <label>Drones in air ({digest.airborneDrones.length})</label>
          {digest.airborneDrones.length === 0 ? (
            <div className="muted" style={{ fontSize: 12 }}>All assigned drones on standby</div>
          ) : (
            <div className="chip-grid">
              {digest.airborneDrones.map((d) => (
                <span key={d.id} className="pill mono">
                  {d.name} · {d.battery !== null ? `${Math.round(d.battery)}%` : '—'} · {Math.round(d.height)}m
                </span>
              ))}
            </div>
          )}
        </div>

        <div className="field-group">
          <label>Key events</label>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, maxHeight: 160, overflowY: 'auto' }}>
            {digest.keyMilestones.map((evt) => (
              <div key={evt.id} style={{ fontSize: 12, color: 'var(--text-2)' }}>
                <span className="mono">{new Date(evt.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>{' '}
                {evt.summary}
              </div>
            ))}
          </div>
        </div>

        <div className="modal-actions">
          <button type="button" className="btn btn-primary" onClick={onClose}>
            Enter situation room
          </button>
        </div>
      </div>
    </div>
  );
}
