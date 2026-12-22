import { useState } from 'react';
import { Link } from 'react-router-dom';
import type { IncidentRecord, Participant } from '@cockpit/protocol';
import { formatElapsedHms } from '../utils/freshness';
import { TESTIDS } from '../testids';
import { IconClock, IconFileText, IconShareLink, IconWifiOff } from './Icons';

export interface IncidentTopBarProps {
  incident: IncidentRecord;
  now: number;
  participants: Participant[];
  isOwner: boolean;
  desktopLayoutMode: 'map' | 'split' | 'video';
  onLayoutChange: (mode: 'map' | 'split' | 'video') => void;
  viewModeOverride: 'auto' | 'field' | 'command';
  onViewModeOverride: (mode: 'auto' | 'field' | 'command') => void;
  lowBandwidthMode: boolean;
  onToggleLowBandwidth: () => void;
  onOpenSitrep: () => void;
  onOpenInvite: () => void;
  onOpenHandover: () => void;
  onOpenEndConfirm: () => void;
  compact?: boolean;
}

export function IncidentTopBar({
  incident,
  now,
  participants,
  isOwner,
  desktopLayoutMode,
  onLayoutChange,
  viewModeOverride,
  onViewModeOverride,
  lowBandwidthMode,
  onToggleLowBandwidth,
  onOpenSitrep,
  onOpenInvite,
  onOpenHandover,
  onOpenEndConfirm,
  compact,
}: IncidentTopBarProps) {
  const [ownerMenuOpen, setOwnerMenuOpen] = useState(false);
  const elapsedSec = Math.max(0, Math.floor(((incident.endedAt ?? now) - incident.startedAt) / 1000));
  const activeCount = participants.filter((p) => p.leftAt === null && p.connected).length;
  const totalCount = participants.filter((p) => p.leftAt === null).length;

  return (
    <header className="incident-topbar" data-testid={TESTIDS.incidentTopBar}>
      <div className="topbar-left">
        <Link to="/" className="topbar-btn" style={{ textDecoration: 'none' }}>
          Cockpit
        </Link>
        <span className={`severity-dot severity-${incident.severity}`} />
        <span className="incident-title" title={incident.title}>
          {incident.title}
        </span>
        <span
          className={`fresh-pill ${incident.status === 'active' ? 'fresh-live' : 'fresh-unavailable'}`}
          data-testid={TESTIDS.incidentStatusPill}
        >
          <span className="fresh-dot" />
          <span>{incident.status === 'active' ? 'Active' : 'Closed'}</span>
        </span>
        <span className="mono muted" style={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 4 }} data-testid={TESTIDS.incidentElapsedTimer}>
          <IconClock size={14} />
          {formatElapsedHms(elapsedSec)}
        </span>
        {!compact && (
          <span className="pill tabular">
            {activeCount}/{totalCount} active
          </span>
        )}
      </div>

      <div className="topbar-right">
        {!compact && (
          <>
            <div className="seg-group" role="group" aria-label="Workspace layout">
              {(['map', 'split', 'video'] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  className={desktopLayoutMode === mode ? 'active' : undefined}
                  onClick={() => onLayoutChange(mode)}
                >
                  {mode === 'map' ? 'Map' : mode === 'split' ? 'Split' : 'Video'}
                </button>
              ))}
            </div>
            <div className="seg-group" role="group" aria-label="Interface mode">
              <button
                type="button"
                className={viewModeOverride === 'field' ? 'active' : undefined}
                onClick={() => onViewModeOverride(viewModeOverride === 'field' ? 'command' : 'field')}
              >
                {viewModeOverride === 'field' ? 'Switch to command view' : 'Switch to field view'}
              </button>
            </div>
          </>
        )}

        {compact && viewModeOverride === 'field' && (
          <button
            type="button"
            className="topbar-btn"
            style={{ minHeight: 44 }}
            onClick={() => onViewModeOverride('command')}
            title="Switch to command view"
          >
            Command view
          </button>
        )}

        <button
          type="button"
          className={`topbar-btn ${lowBandwidthMode ? 'active' : ''}`}
          data-testid={TESTIDS.dataSaverToggle}
          onClick={onToggleLowBandwidth}
          title="Pause video to preserve map and messages"
        >
          <IconWifiOff size={14} />
          {!compact && 'Data saver'}
        </button>

        <button type="button" className="topbar-btn" data-testid={TESTIDS.sitrepOpenBtn} onClick={onOpenSitrep}>
          <IconFileText size={14} />
          {compact ? 'Brief' : 'Situation brief'}
        </button>

        {compact && isOwner && incident.status === 'active' && (
          <div style={{ position: 'relative' }}>
            <button
              type="button"
              className="topbar-btn"
              style={{ minHeight: 44 }}
              aria-expanded={ownerMenuOpen}
              onClick={() => setOwnerMenuOpen((v) => !v)}
            >
              Owner
            </button>
            {ownerMenuOpen && (
              <div
                style={{
                  position: 'absolute',
                  right: 0,
                  top: '100%',
                  marginTop: 4,
                  background: 'var(--bg-level-1)',
                  border: '1px solid var(--outline-secondary)',
                  borderRadius: 8,
                  padding: 6,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 4,
                  minWidth: 168,
                  zIndex: 40,
                }}
              >
                <button
                  type="button"
                  className="topbar-btn"
                  style={{ minHeight: 44, justifyContent: 'flex-start' }}
                  onClick={() => {
                    setOwnerMenuOpen(false);
                    onOpenInvite();
                  }}
                >
                  Invite responders
                </button>
                <button
                  type="button"
                  className="topbar-btn"
                  style={{ minHeight: 44, justifyContent: 'flex-start' }}
                  onClick={() => {
                    setOwnerMenuOpen(false);
                    onOpenHandover();
                  }}
                >
                  Handover
                </button>
                <button
                  type="button"
                  className="topbar-btn danger"
                  style={{ minHeight: 44, justifyContent: 'flex-start' }}
                  onClick={() => {
                    setOwnerMenuOpen(false);
                    onOpenEndConfirm();
                  }}
                >
                  End incident
                </button>
              </div>
            )}
          </div>
        )}

        {!compact && incident.status === 'active' && (
          <button type="button" className="topbar-btn" data-testid={TESTIDS.inviteModalBtn} onClick={onOpenInvite}>
            <IconShareLink size={14} />
            Invite responders
          </button>
        )}

        {!compact && isOwner && incident.status === 'active' && (
          <>
            <button type="button" className="topbar-btn" onClick={onOpenHandover}>
              Handover
            </button>
            <button type="button" className="topbar-btn danger" data-testid={TESTIDS.endIncidentBtn} onClick={onOpenEndConfirm}>
              End incident
            </button>
          </>
        )}
      </div>
    </header>
  );
}
