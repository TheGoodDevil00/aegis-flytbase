import { useState } from 'react';
import { AGENCY_LABELS, type IncidentMessage, type Participant } from '@cockpit/protocol';
import { TESTIDS } from '../testids';
import { IconCheckCircle, IconChevronDown, IconShieldAlert } from './Icons';

export interface FlashOrderBannerProps {
  order: IncidentMessage;
  participants: Participant[];
  selfParticipantId: string | null;
  onAck: (msgId: string) => void;
  mobile?: boolean;
  unackedCount?: number;
}

export function FlashOrderBanner({ order, participants, selfParticipantId, onAck, mobile, unackedCount = 1 }: FlashOrderBannerProps) {
  const [expanded, setExpanded] = useState(false);
  const activeCrew = participants.filter((p) => p.leftAt === null);
  const eligible = activeCrew.filter((p) => p.id !== order.sender.id);
  const ackedCount = eligible.filter((p) => order.ackedBy.includes(p.id)).length;
  const selfAcked = selfParticipantId ? order.ackedBy.includes(selfParticipantId) : false;
  const isSender = selfParticipantId === order.sender.id;
  const queueTag = unackedCount > 1 ? `1 of ${unackedCount} unacknowledged` : null;

  if (mobile && !isSender && !selfAcked) {
    return (
      <button
        type="button"
        role="alert"
        aria-live="assertive"
        className="field-urgent-bar"
        data-testid={TESTIDS.flashOrderBanner}
        onClick={() => onAck(order.id)}
      >
        <span data-testid={TESTIDS.flashOrderAckBtn}>
          Acknowledge{queueTag ? ` (${queueTag})` : ''}: {order.text}
        </span>
      </button>
    );
  }

  const pending = eligible.filter((p) => !order.ackedBy.includes(p.id));

  return (
    <div role="alert" aria-live="assertive" data-testid={TESTIDS.flashOrderBanner}>
      <div className="flash-banner">
        <div className="flash-banner-main">
          <IconShieldAlert size={16} />
          <span className="flash-banner-text">{order.text}</span>
          {queueTag && (
            <span className="pill" style={{ color: 'var(--error-50)', background: 'var(--error-container)' }}>
              {queueTag}
            </span>
          )}
          <span className="flash-banner-meta">
            {order.sender.name} · {new Date(order.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
          </span>
        </div>
        <div className="flash-banner-actions">
          <button
            type="button"
            className="topbar-btn mono"
            data-testid={TESTIDS.flashOrderAckCount}
            onClick={() => setExpanded((v) => !v)}
          >
            Acknowledged {ackedCount}/{eligible.length}
            <IconChevronDown size={14} />
          </button>
          {!isSender && (
            <button
              type="button"
              className={`topbar-btn ${selfAcked ? 'active' : 'danger'}`}
              data-testid={TESTIDS.flashOrderAckBtn}
              disabled={selfAcked}
              onClick={() => onAck(order.id)}
            >
              <IconCheckCircle size={14} />
              {selfAcked ? 'Acknowledged' : 'Acknowledge order'}
            </button>
          )}
        </div>
      </div>
      {expanded && (
        <div className="flash-ack-detail">
          <span>
            Confirmed:{' '}
            {eligible.filter((p) => order.ackedBy.includes(p.id)).map((p) => p.name).join(', ') || 'None'}
          </span>
          <span>
            Pending:{' '}
            {pending
              .map((p) => `${p.name} (${AGENCY_LABELS[p.role]}${p.connected ? '' : ', offline'})`)
              .join(', ') || 'None'}
          </span>
        </div>
      )}
    </div>
  );
}
