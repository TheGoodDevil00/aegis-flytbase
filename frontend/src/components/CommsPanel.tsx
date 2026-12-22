import { useEffect, useState } from 'react';
import {
  AGENCY_LABELS,
  type AgencyRole,
  type ContextRef,
  type DroneViewRequest,
  type FieldObservation,
  type GeoPoint,
  type IncidentMessage,
  type MessageScope,
  type Participant,
  type PinCategory,
} from '@cockpit/protocol';
import { useTelemetryStore } from '../store/telemetry.store';
import { TESTIDS } from '../testids';
import { formatCoords, haversineDistanceM } from '../utils/geo';
import { IconCameraCapture, IconMapPin, IconSend } from './Icons';

const QUICK_REPLIES = ['En route', 'On scene', 'Hold', 'All clear'] as const;
const MAX_UPLOAD_DATA_URL_LEN = 300_000;

function compressImageFile(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Could not read image file'));
    reader.onload = () => {
      if (typeof reader.result !== 'string') {
        reject(new Error('Invalid image file'));
        return;
      }
      const img = new Image();
      img.onerror = () => reject(new Error('File is not a valid image'));
      img.onload = () => {
        try {
          const maxW = 960;
          const scale = img.width > maxW ? maxW / img.width : 1;
          const w = Math.max(1, Math.round(img.width * scale));
          const h = Math.max(1, Math.round(img.height * scale));
          const canvas = document.createElement('canvas');
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext('2d');
          if (!ctx) {
            reject(new Error('Could not process image'));
            return;
          }
          ctx.drawImage(img, 0, 0, w, h);
          let out = canvas.toDataURL('image/jpeg', 0.72);
          if (out.length > MAX_UPLOAD_DATA_URL_LEN) {
            out = canvas.toDataURL('image/jpeg', 0.52);
          }
          if (out.length > MAX_UPLOAD_DATA_URL_LEN) {
            reject(new Error('Compressed image still exceeds 300 KB'));
            return;
          }
          resolve(out);
        } catch {
          reject(new Error('Could not compress image'));
        }
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

export interface CommsPanelProps {
  messages: IncidentMessage[];
  observations: FieldObservation[];
  droneRequests: DroneViewRequest[];
  participants: Participant[];
  selfParticipantId: string | null;
  queuedMessageIds: Set<string>;
  incidentLocation: GeoPoint;
  isOwner: boolean;
  fieldMode?: boolean;
  directTarget?: Participant | null;
  pendingFrameData?: { dataUrl: string; deviceId: string } | null;
  onClearPendingFrame?: () => void;
  requestedTab?: { tab: 'messages' | 'observations' | 'requests'; seq: number } | null;
  onSendMessage: (input: {
    scope: MessageScope;
    targetRole?: AgencyRole;
    targetParticipantId?: string;
    priority?: 'normal' | 'urgent_order';
    text: string;
    contextRef?: ContextRef;
  }) => Promise<void>;
  onAckMessage: (msgId: string) => void;
  onCreateObservation: (input: {
    caption: string;
    category: PinCategory;
    coordinates: GeoPoint;
    mediaDataUrl?: string;
    sourceDeviceId?: string;
  }) => Promise<void>;
  onCreateDroneRequest: (input: { mode: 'inspect_point' | 'watch_me'; coordinates: GeoPoint; note: string }) => Promise<void>;
  onUpdateDroneRequest: (reqId: string, status: DroneViewRequest['status'], assignedDroneId?: string) => void;
  onFocusContext: (ref: ContextRef) => void;
}

export function CommsPanel({
  messages,
  observations,
  droneRequests,
  participants,
  selfParticipantId,
  queuedMessageIds,
  incidentLocation,
  isOwner,
  fieldMode = false,
  directTarget,
  pendingFrameData,
  onClearPendingFrame,
  requestedTab,
  onSendMessage,
  onAckMessage,
  onCreateObservation,
  onCreateDroneRequest,
  onUpdateDroneRequest,
  onFocusContext,
}: CommsPanelProps) {
  const [tab, setTab] = useState<'messages' | 'observations' | 'requests'>('messages');
  const [text, setText] = useState('');
  const [sendError, setSendError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [scope, setScope] = useState<MessageScope>('everyone');
  const [targetParticipantId, setTargetParticipantId] = useState('');
  const [urgent, setUrgent] = useState(false);

  const [obsCaption, setObsCaption] = useState('');
  const [obsCategory, setObsCategory] = useState<PinCategory>('hazard');
  const [obsMedia, setObsMedia] = useState<string | undefined>(undefined);
  const [obsError, setObsError] = useState<string | null>(null);

  const [reqNote, setReqNote] = useState('');
  const [reqMode, setReqMode] = useState<'inspect_point' | 'watch_me'>('inspect_point');

  const self = participants.find((p) => p.id === selfParticipantId);
  const canIssueUrgent = isOwner || self?.role === 'command';
  const canPilot = isOwner || self?.role === 'drone_ops' || self?.role === 'command';
  const droneData = useTelemetryStore((s) => s.data);
  const devices = useTelemetryStore((s) => s.devices);

  useEffect(() => {
    if (requestedTab) setTab(requestedTab.tab);
  }, [requestedTab]);

  useEffect(() => {
    if (directTarget) {
      setTab('messages');
      setScope('direct');
      setTargetParticipantId(directTarget.id);
    }
  }, [directTarget]);

  useEffect(() => {
    if (pendingFrameData) {
      setTab('observations');
      setObsMedia(pendingFrameData.dataUrl);
      setObsCaption((prev) => prev || `Aerial frame from ${pendingFrameData.deviceId}`);
    }
  }, [pendingFrameData]);

  const sendDirectDisabled = scope === 'direct' && !targetParticipantId;

  const handleSend = async (overrideText?: string) => {
    const trimmed = (overrideText ?? text).trim();
    if (!trimmed || sendDirectDisabled || sending) return;
    setSendError(null);
    setSending(true);
    try {
      await onSendMessage({
        scope,
        targetRole: scope === 'team' ? self?.role : undefined,
        targetParticipantId: scope === 'direct' ? targetParticipantId || undefined : undefined,
        priority: urgent && canIssueUrgent ? 'urgent_order' : 'normal',
        text: trimmed,
      });
      if (!overrideText) setText('');
      setUrgent(false);
    } catch (err) {
      if (!overrideText) setText(trimmed);
      setSendError((err as Error).message || 'Could not send message');
    } finally {
      setSending(false);
    }
  };

  const handleObsFile = async (file: File | undefined) => {
    setObsError(null);
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      setObsError('Please choose a valid image file (JPEG, PNG, or WebP)');
      return;
    }
    try {
      const compressed = await compressImageFile(file);
      setObsMedia(compressed);
    } catch (err) {
      setObsError((err as Error).message || 'Could not process image');
    }
  };

  const handleObsSubmit = async () => {
    const caption = obsCaption.trim();
    if (!caption) return;
    setObsError(null);
    const coords = self?.location ?? incidentLocation;
    try {
      await onCreateObservation({
        caption,
        category: obsCategory,
        coordinates: coords,
        mediaDataUrl: obsMedia,
        sourceDeviceId: pendingFrameData?.deviceId,
      });
      setObsCaption('');
      setObsMedia(undefined);
      onClearPendingFrame?.();
    } catch (err) {
      setObsError((err as Error).message || 'Could not share observation');
    }
  };

  const handleReqSubmit = async () => {
    const coords = self?.location ?? incidentLocation;
    await onCreateDroneRequest({
      mode: reqMode,
      coordinates: coords,
      note: reqNote.trim() || (reqMode === 'watch_me' ? 'Watch my position' : 'Inspect marked location'),
    });
    setReqNote('');
  };

  const describeRecommendation = (req: DroneViewRequest): string => {
    if (!req.recommendedDroneId) return 'None available';
    const info = devices.find((d) => d.id === req.recommendedDroneId);
    const dd = droneData[req.recommendedDroneId];
    const pos = dd?.global_position?.position;
    const dist = pos ? `${Math.round(haversineDistanceM({ latitude: pos.latitude, longitude: pos.longitude }, req.coordinates))}m` : null;
    const bat = dd?.battery?.percent !== undefined ? `${Math.round(dd.battery.percent)}%` : null;
    const meta = [dist, bat].filter(Boolean).join(' · ');
    return `${info?.name ?? req.recommendedDroneId}${meta ? ` (${meta})` : ''}`;
  };

  const computeEligibleTotal = (m: IncidentMessage): number => {
    const active = participants.filter((p) => p.leftAt === null);
    if (m.scope === 'everyone') return Math.max(1, active.length);
    if (m.scope === 'team') {
      return Math.max(1, active.filter((p) => p.role === m.targetRole || p.id === m.sender.id).length);
    }
    return m.targetParticipantId && m.targetParticipantId !== m.sender.id ? 2 : 1;
  };

  return (
    <aside className="comms-panel" data-testid={TESTIDS.commsPanel}>
      <div className="comms-tabs" role="tablist">
        <button type="button" role="tab" aria-selected={tab === 'messages'} className={`comms-tab ${tab === 'messages' ? 'active' : ''}`} onClick={() => setTab('messages')}>
          Messages ({messages.length})
        </button>
        <button type="button" role="tab" aria-selected={tab === 'observations'} className={`comms-tab ${tab === 'observations' ? 'active' : ''}`} onClick={() => setTab('observations')}>
          Observations ({observations.length})
        </button>
        <button type="button" role="tab" aria-selected={tab === 'requests'} className={`comms-tab ${tab === 'requests' ? 'active' : ''}`} onClick={() => setTab('requests')}>
          Drone requests ({droneRequests.filter((r) => r.status !== 'resolved').length})
        </button>
      </div>

      {tab === 'messages' && (
        <>
          <div className="comms-body">
            {messages.length === 0 && <div className="muted" style={{ fontSize: 12 }}>No messages yet</div>}
            {messages.map((m) => {
              const queued = queuedMessageIds.has(m.clientMsgId);
              const isUrgent = m.priority === 'urgent_order';
              const selfAcked = selfParticipantId ? m.ackedBy.includes(selfParticipantId) : false;
              const eligibleTotal = computeEligibleTotal(m);
              return (
                <div
                  key={m.id}
                  className={`msg-card ${isUrgent ? 'urgent' : ''} ${queued ? 'queued' : ''}`}
                  data-testid={`msg-card-${m.clientMsgId}`}
                >
                  <div className="msg-head">
                    <span className="msg-sender">
                      {m.sender.name} · {AGENCY_LABELS[m.sender.role]}
                    </span>
                    <span className="mono">
                      {m.scope === 'everyone' ? 'Everyone' : m.scope === 'team' ? `Team` : 'Direct'} ·{' '}
                      {new Date(m.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                    </span>
                  </div>
                  <div className="msg-text">{m.text}</div>
                  {m.contextRef && (
                    <button type="button" className="context-chip" style={{ alignSelf: 'flex-start' }} onClick={() => onFocusContext(m.contextRef!)}>
                      <IconMapPin size={12} />
                      {m.contextRef.label ?? 'View on map'}
                    </button>
                  )}
                  <div className="msg-foot">
                    <span className="mono">
                      {queued ? 'Queued · sending on reconnect' : `Delivered ${m.deliveredTo.length}/${eligibleTotal}`}
                      {isUrgent ? ` · Acked ${m.ackedBy.length}` : ''}
                    </span>
                    {isUrgent && m.sender.id !== selfParticipantId && !queued && (
                      <button type="button" className="btn btn-small" disabled={selfAcked} onClick={() => onAckMessage(m.id)}>
                        {selfAcked ? 'Acknowledged' : 'Acknowledge'}
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          <div className="comms-composer">
            {fieldMode && (
              <div className="chip-grid" style={{ gap: 4 }}>
                {QUICK_REPLIES.map((chip) => (
                  <button
                    key={chip}
                    type="button"
                    className="choice-pill"
                    style={{ minHeight: 32, padding: '2px 10px', fontSize: 12 }}
                    disabled={sendDirectDisabled || sending}
                    onClick={() => void handleSend(chip)}
                  >
                    {chip}
                  </button>
                ))}
              </div>
            )}
            <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
              <select
                className="field-select"
                aria-label="Message audience"
                style={{ width: 'auto', flex: 1, padding: '6px 8px' }}
                data-testid={TESTIDS.commsScopeSelect}
                value={scope}
                onChange={(e) => setScope(e.target.value as MessageScope)}
              >
                <option value="everyone">Everyone</option>
                <option value="team">My team ({self ? AGENCY_LABELS[self.role] : 'Team'})</option>
                <option value="direct">Direct message</option>
              </select>
              {canIssueUrgent && (
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12, color: urgent ? 'var(--error-50)' : 'var(--text-2)', whiteSpace: 'nowrap' }}>
                  <input
                    type="checkbox"
                    data-testid={TESTIDS.commsUrgentToggle}
                    checked={urgent}
                    onChange={(e) => setUrgent(e.target.checked)}
                  />
                  Urgent order
                </label>
              )}
            </div>
            {scope === 'direct' && (
              <select
                className="field-select"
                aria-label="Direct recipient"
                style={{ padding: '6px 8px' }}
                value={targetParticipantId}
                onChange={(e) => setTargetParticipantId(e.target.value)}
              >
                <option value="">Select recipient</option>
                {participants
                  .filter((p) => p.id !== selfParticipantId && p.leftAt === null)
                  .map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name} ({AGENCY_LABELS[p.role]})
                    </option>
                  ))}
              </select>
            )}
            {sendError && <div style={{ color: 'var(--error-50)', fontSize: 11 }}>{sendError}</div>}
            <div style={{ display: 'flex', gap: 6 }}>
              <input
                type="text"
                className="field-input"
                aria-label="Message text"
                placeholder={urgent ? 'Issue urgent order' : 'Write update'}
                data-testid={TESTIDS.commsInput}
                value={text}
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    void handleSend();
                  }
                }}
              />
              <button
                type="button"
                className="btn btn-primary btn-small"
                disabled={sendDirectDisabled || sending}
                data-testid={TESTIDS.commsSendBtn}
                onClick={() => void handleSend()}
                aria-label="Send message"
              >
                <IconSend size={14} />
              </button>
            </div>
          </div>
        </>
      )}

      {tab === 'observations' && (
        <>
          <div className="comms-body">
            {observations.length === 0 && <div className="muted" style={{ fontSize: 12 }}>No field observations shared yet</div>}
            {observations.map((o) => (
              <div key={o.id} className="obs-card">
                <div className="msg-head">
                  <span className="msg-sender">{o.createdBy.name}</span>
                  <span className="mono">{o.category}</span>
                </div>
                {o.mediaDataUrl && <img src={o.mediaDataUrl} alt={o.caption} className="obs-img" />}
                <div className="msg-text">{o.caption}</div>
                <div className="msg-foot">
                  <span className="mono">{formatCoords(o.coordinates)}</span>
                  <button
                    type="button"
                    className="context-chip"
                    onClick={() => onFocusContext({ observationId: o.id, coordinates: o.coordinates, label: o.caption })}
                  >
                    Show on map
                  </button>
                </div>
              </div>
            ))}
          </div>
          <div className="comms-composer">
            {obsError && <div style={{ color: 'var(--error-50)', fontSize: 11 }}>{obsError}</div>}
            <input
              type="text"
              className="field-input"
              placeholder="Describe what you see"
              value={obsCaption}
              onChange={(e) => setObsCaption(e.target.value)}
            />
            <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
              <select className="field-select" style={{ padding: '6px 8px' }} value={obsCategory} onChange={(e) => setObsCategory(e.target.value as PinCategory)}>
                <option value="hazard">Hazard</option>
                <option value="structure">Structure</option>
                <option value="person">Person</option>
                <option value="staging">Staging</option>
                <option value="access">Access</option>
                <option value="general">General</option>
              </select>
              <label className="topbar-btn" style={{ cursor: 'pointer' }}>
                <IconCameraCapture size={14} />
                Photo
                <input type="file" accept="image/jpeg,image/png,image/webp" style={{ display: 'none' }} onChange={(e) => void handleObsFile(e.target.files?.[0])} />
              </label>
              <button type="button" className="btn btn-primary btn-small" onClick={() => void handleObsSubmit()}>
                Share
              </button>
            </div>
          </div>
        </>
      )}

      {tab === 'requests' && (
        <div className="comms-body" data-testid={TESTIDS.droneRequestQueue}>
          <div className="obs-card">
            <div className="seg-group" style={{ width: '100%' }}>
              <button type="button" style={{ flex: 1 }} className={reqMode === 'inspect_point' ? 'active' : undefined} onClick={() => setReqMode('inspect_point')}>
                Inspect spot
              </button>
              <button type="button" style={{ flex: 1 }} className={reqMode === 'watch_me' ? 'active' : undefined} onClick={() => setReqMode('watch_me')}>
                Watch my position
              </button>
            </div>
            <input
              type="text"
              className="field-input"
              placeholder="Note for drone operator"
              value={reqNote}
              onChange={(e) => setReqNote(e.target.value)}
            />
            <button type="button" className="btn btn-primary btn-small" data-testid={TESTIDS.requestDroneBtn} onClick={() => void handleReqSubmit()}>
              Request drone view
            </button>
          </div>

          {droneRequests.length === 0 && <div className="muted" style={{ fontSize: 12 }}>No active drone requests</div>}
          {droneRequests.map((req) => (
            <div key={req.id} className="obs-card">
              <div className="msg-head">
                <span className="msg-sender">{req.requester.name}</span>
                <span className="pill">{req.status.replace('_', ' ')}</span>
              </div>
              <div className="msg-text">{req.note}</div>
              <div className="muted" style={{ fontSize: 11 }}>
                Recommended: <span className="mono">{describeRecommendation(req)}</span>
              </div>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="context-chip"
                  onClick={() => onFocusContext({ droneRequestId: req.id, coordinates: req.coordinates, label: req.note })}
                >
                  Center map
                </button>
                {canPilot && req.status === 'pending' && (
                  <button
                    type="button"
                    className="btn btn-small"
                    onClick={() => onUpdateDroneRequest(req.id, 'assigned', req.recommendedDroneId ?? undefined)}
                  >
                    Assign
                  </button>
                )}
                {canPilot && req.status === 'assigned' && (
                  <button type="button" className="btn btn-small" onClick={() => onUpdateDroneRequest(req.id, 'on_target', req.assignedDroneId ?? undefined)}>
                    On target
                  </button>
                )}
                {(canPilot || req.requester.id === selfParticipantId) && req.status !== 'resolved' && (
                  <button type="button" className="btn btn-small" onClick={() => onUpdateDroneRequest(req.id, 'resolved', req.assignedDroneId ?? undefined)}>
                    Resolve
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </aside>
  );
}
