import { randomBytes } from 'node:crypto';
import { AGENCY_LABELS, haversineDistanceM, parseTopic } from '@cockpit/protocol';
import type {
  AgencyRole,
  AlertPayload,
  AnnotationGeometry,
  AnnotationKind,
  AttitudePayload,
  AuditEvent,
  AuditEventType,
  BatteryPayload,
  ContextRef,
  DeviceInfo,
  DeviceMode,
  DroneRequestStatus,
  DroneViewRequest,
  FieldObservation,
  FlightStatus,
  FlightStatusPayload,
  GeoPoint,
  GlobalPositionPayload,
  IncidentMessage,
  IncidentRecord,
  IncidentReviewBundle,
  IncidentStateBundle,
  MessagePriority,
  MessageScope,
  Participant,
  PinCategory,
  PublishMessage,
  SitRepDigest,
  SpatialAnnotation,
  TrajectoryKeyframe,
} from '@cockpit/protocol';
import type { BugRegistry } from '../bugs/registry.js';

const MAX_KEYFRAMES = 7200; // 2 hours at 1 Hz
const MAX_MEDIA_DATA_URL_LEN = 500_000;
const DOUBLE_JOIN_DEDUP_MS = 3000;
const STATIONARY_MOVE_M = 5;

function makeToken(): string {
  return randomBytes(16).toString('base64url');
}

function makeId(prefix: string): string {
  return `${prefix}-${randomBytes(6).toString('hex')}`;
}

function deepFreeze<T>(obj: T): T {
  if (obj === null || typeof obj !== 'object') return obj;
  if (Object.isFrozen(obj)) return obj;
  Object.freeze(obj);
  for (const key of Object.keys(obj as Record<string, unknown>)) {
    deepFreeze((obj as Record<string, unknown>)[key]);
  }
  return obj;
}

export interface CreateIncidentInput {
  title: string;
  summary?: string;
  severity?: 'moderate' | 'major' | 'critical';
  ownerName?: string;
  ownerRole?: AgencyRole;
  location: GeoPoint;
  initialPerimeter?: GeoPoint[];
  assignedDroneIds?: string[];
}

export interface JoinIncidentInput {
  name: string;
  role: AgencyRole;
  deviceMode: DeviceMode;
  clientJoinKey?: string;
  location?: GeoPoint;
}

export interface CreateAnnotationInput {
  kind: AnnotationKind;
  category?: PinCategory;
  label: string;
  notes?: string;
  assignedTeam?: AgencyRole;
  geometry: AnnotationGeometry;
  supersedesId?: string;
  clientAnnId?: string;
}

export interface SendMessageInput {
  clientMsgId: string;
  scope: MessageScope;
  targetRole?: AgencyRole;
  targetParticipantId?: string;
  priority?: MessagePriority;
  text: string;
  contextRef?: ContextRef;
}

export interface CreateObservationInput {
  clientObsId: string;
  caption: string;
  category: PinCategory;
  coordinates: GeoPoint;
  mediaDataUrl?: string;
  sourceDeviceId?: string;
  createPin?: boolean;
}

export interface CreateDroneRequestInput {
  mode: 'inspect_point' | 'watch_me';
  coordinates: GeoPoint;
  note: string;
}

export interface TokenResolution {
  kind: 'participant' | 'owner' | 'review';
  incidentId: string;
  participantId?: string;
}

export interface IncidentPatch {
  type:
    | 'participant'
    | 'annotation'
    | 'annotations'
    | 'message'
    | 'observation'
    | 'drone_request'
    | 'incident'
    | 'handover_token';
  payload: unknown;
  scope?: MessageScope;
  targetRole?: AgencyRole;
  targetParticipantId?: string;
  senderParticipantId?: string;
}

export interface IncidentManagerHooks {
  onPatch?: (incidentId: string, patch: IncidentPatch) => void;
  onAuditEvent?: (incidentId: string, event: AuditEvent) => void;
  onClosed?: (incidentId: string, incident: IncidentRecord) => void;
}

export interface IncidentManagerOptions {
  bugs: BugRegistry;
  stationaryThresholdMs?: number;
  hooks?: IncidentManagerHooks;
}

interface InternalIncident {
  record: IncidentRecord;
  joinToken: string;
  ownerToken: string;
  reviewToken: string;
  participants: Map<string, Participant>;
  participantTokens: Map<string, string>; // participantId -> token
  joinKeys: Map<string, string>; // clientJoinKey -> participantId
  sockets: Map<string, Set<string>>; // participantId -> socketIds
  lastDisconnectEventAt: Map<string, number>;
  lastConnectEventAt: Map<string, number>;
  annotations: SpatialAnnotation[];
  annotationClientIds: Map<string, SpatialAnnotation>;
  messages: IncidentMessage[];
  messageClientIds: Map<string, IncidentMessage>;
  observations: FieldObservation[];
  observationClientIds: Map<string, FieldObservation>;
  droneRequests: DroneViewRequest[];
  timeline: AuditEvent[];
  keyframes: TrajectoryKeyframe[];
  lastKeyframeAt: number;
  droneStates: Map<string, FlightStatus>;
  frozenArchive: IncidentReviewBundle | null;
}

interface DroneLiveCache {
  lat?: number;
  lon?: number;
  height?: number;
  yaw?: number;
  battery?: number;
  status?: FlightStatus;
}

export class IncidentError extends Error {
  constructor(
    public status: number,
    public code: string,
    message?: string,
  ) {
    super(message ?? code);
  }
}

function isMessageVisibleTo(msg: IncidentMessage, participant: Participant | undefined): boolean {
  if (!participant) return false;
  if (msg.scope === 'everyone') return true;
  if (msg.sender.id === participant.id) return true;
  if (participant.isOwner || participant.role === 'command') return true;
  if (msg.scope === 'team') return msg.targetRole === participant.role;
  if (msg.scope === 'direct') return msg.targetParticipantId === participant.id;
  return false;
}

function eligibleRecipientIds(msg: { scope: MessageScope; targetRole?: AgencyRole; targetParticipantId?: string; sender: { id: string } }, participants: Iterable<Participant>, connectedOnly: boolean): string[] {
  const out = new Set<string>();
  out.add(msg.sender.id);
  for (const p of participants) {
    if (connectedOnly && !p.connected) continue;
    if (p.leftAt !== null) continue;
    if (msg.scope === 'everyone') out.add(p.id);
    else if (msg.scope === 'team' && (p.role === msg.targetRole || p.role === 'command' || p.isOwner)) out.add(p.id);
    else if (msg.scope === 'direct' && (p.id === msg.targetParticipantId || p.id === msg.sender.id)) out.add(p.id);
  }
  return Array.from(out);
}

export class IncidentManager {
  private readonly bugs: BugRegistry;
  private readonly stationaryThresholdMs: number;
  private hooks: IncidentManagerHooks;

  private incidents = new Map<string, InternalIncident>();
  private joinTokenIndex = new Map<string, string>(); // joinToken -> incidentId
  private ownerTokenIndex = new Map<string, string>(); // ownerToken -> incidentId
  private reviewTokenIndex = new Map<string, string>(); // reviewToken -> incidentId
  private participantTokenIndex = new Map<string, { incidentId: string; participantId: string }>();
  private droneCache = new Map<string, DroneLiveCache>();
  private stationaryTimer: ReturnType<typeof setInterval> | null = null;

  constructor(opts: IncidentManagerOptions) {
    this.bugs = opts.bugs;
    this.stationaryThresholdMs = opts.stationaryThresholdMs ?? Number(process.env.STATIONARY_WARN_MS ?? 600_000);
    this.hooks = opts.hooks ?? {};
  }

  setHooks(hooks: IncidentManagerHooks): void {
    this.hooks = hooks;
  }

  startWatchers(): void {
    if (this.stationaryTimer) return;
    this.stationaryTimer = setInterval(() => this.checkStationaryParticipants(), 2000);
    this.stationaryTimer.unref?.();
  }

  stopWatchers(): void {
    if (this.stationaryTimer) {
      clearInterval(this.stationaryTimer);
      this.stationaryTimer = null;
    }
  }

  private getInternal(incidentId: string): InternalIncident {
    const inc = this.incidents.get(incidentId);
    if (!inc) throw new IncidentError(404, 'incident_not_found');
    return inc;
  }

  private assertActive(inc: InternalIncident): void {
    if (inc.record.status === 'closed') {
      throw new IncidentError(410, 'incident_closed', 'This incident has ended');
    }
  }

  private appendAudit(
    inc: InternalIncident,
    type: AuditEventType,
    actor: { id: string; name: string; role: AgencyRole | 'system' },
    summary: string,
    payload: Record<string, unknown> = {},
    contextRef?: ContextRef,
  ): AuditEvent {
    const seq = inc.record.latestSeq + 1;
    inc.record.latestSeq = seq;
    const event: AuditEvent = {
      id: makeId('evt'),
      incidentId: inc.record.id,
      seq,
      timestamp: Date.now(),
      type,
      actor,
      summary,
      ...(contextRef ? { contextRef } : {}),
      payload,
    };
    inc.timeline.push(event);
    this.hooks.onAuditEvent?.(inc.record.id, event);
    return event;
  }

  createIncident(input: CreateIncidentInput): {
    incident: IncidentRecord;
    participant: Participant;
    joinToken: string;
    participantToken: string;
    ownerToken: string;
    reviewToken: string;
  } {
    const title = (input.title ?? '').trim();
    if (!title) throw new IncidentError(400, 'title_required');
    if (
      !input.location ||
      !Number.isFinite(input.location.latitude) ||
      !Number.isFinite(input.location.longitude)
    ) {
      throw new IncidentError(400, 'location_required');
    }

    const now = Date.now();
    const id = makeId('inc');
    const ownerId = makeId('prt');
    const joinToken = makeToken();
    const ownerToken = makeToken();
    const participantToken = makeToken();
    const reviewToken = makeToken();
    const assignedDroneIds = Array.isArray(input.assignedDroneIds)
      ? Array.from(new Set(input.assignedDroneIds.filter((d): d is string => typeof d === 'string' && d.length > 0)))
      : [];

    const record: IncidentRecord = {
      id,
      title,
      summary: (input.summary ?? '').trim(),
      severity: input.severity ?? 'critical',
      status: 'active',
      location: {
        latitude: input.location.latitude,
        longitude: input.location.longitude,
        ...(input.location.altitude !== undefined ? { altitude: input.location.altitude } : {}),
      },
      assignedDroneIds,
      startedAt: now,
      endedAt: null,
      ownerParticipantId: ownerId,
      latestSeq: 0,
    };

    const owner: Participant = {
      id: ownerId,
      incidentId: id,
      name: (input.ownerName ?? '').trim() || 'Incident Commander',
      role: input.ownerRole ?? 'drone_ops',
      deviceMode: 'command',
      isOwner: true,
      connected: true,
      joinedAt: now,
      leftAt: null,
      lastSeenAt: now,
      location: null,
      locationUpdatedAt: null,
      lastMovedAt: null,
      stationaryAlert: false,
    };

    const inc: InternalIncident = {
      record,
      joinToken,
      ownerToken,
      reviewToken,
      participants: new Map([[ownerId, owner]]),
      participantTokens: new Map([[ownerId, participantToken]]),
      joinKeys: new Map(),
      sockets: new Map(),
      lastDisconnectEventAt: new Map(),
      lastConnectEventAt: new Map(),
      annotations: [],
      annotationClientIds: new Map(),
      messages: [],
      messageClientIds: new Map(),
      observations: [],
      observationClientIds: new Map(),
      droneRequests: [],
      timeline: [],
      keyframes: [],
      lastKeyframeAt: 0,
      droneStates: new Map(),
      frozenArchive: null,
    };

    this.incidents.set(id, inc);
    this.joinTokenIndex.set(joinToken, id);
    this.ownerTokenIndex.set(ownerToken, id);
    this.reviewTokenIndex.set(reviewToken, id);
    this.participantTokenIndex.set(participantToken, { incidentId: id, participantId: ownerId });

    this.appendAudit(inc, 'incident.started', { id: owner.id, name: owner.name, role: owner.role }, `Started incident: ${title}`, {
      severity: record.severity,
      assignedDroneIds,
      location: record.location,
    });

    if (Array.isArray(input.initialPerimeter) && input.initialPerimeter.length >= 3) {
      const ann: SpatialAnnotation = {
        id: makeId('ann'),
        incidentId: id,
        kind: 'hazard_zone',
        category: 'hazard',
        label: 'Initial incident perimeter',
        geometry: { type: 'Polygon', coordinates: input.initialPerimeter },
        version: 1,
        status: 'active',
        createdBy: { id: owner.id, name: owner.name, role: owner.role },
        createdAt: now,
        updatedAt: now,
      };
      inc.annotations.push(ann);
      this.appendAudit(
        inc,
        'annotation.created',
        { id: owner.id, name: owner.name, role: owner.role },
        `Marked perimeter: ${ann.label}`,
        { annotationId: ann.id, kind: ann.kind },
        { annotationId: ann.id, label: ann.label },
      );
    }

    return {
      incident: { ...record },
      participant: { ...owner },
      joinToken,
      participantToken,
      ownerToken,
      reviewToken,
    };
  }

  listActiveIncidents(): IncidentRecord[] {
    const out: IncidentRecord[] = [];
    for (const inc of this.incidents.values()) {
      if (inc.record.status === 'active') out.push({ ...inc.record });
    }
    return out.sort((a, b) => b.startedAt - a.startedAt);
  }

  getJoinMetadata(joinToken: string): {
    incidentId: string;
    title: string;
    summary: string;
    severity: IncidentRecord['severity'];
    status: IncidentRecord['status'];
    startedAt: number;
    location: GeoPoint;
  } {
    const incidentId = this.joinTokenIndex.get(joinToken);
    if (!incidentId) throw new IncidentError(404, 'invalid_join_token');
    const inc = this.getInternal(incidentId);
    this.assertActive(inc);
    return {
      incidentId: inc.record.id,
      title: inc.record.title,
      summary: inc.record.summary,
      severity: inc.record.severity,
      status: inc.record.status,
      startedAt: inc.record.startedAt,
      location: inc.record.location,
    };
  }

  joinIncident(
    joinToken: string,
    input: JoinIncidentInput,
  ): {
    incident: IncidentRecord;
    participant: Participant;
    participantToken: string;
    reviewToken: string;
    deduplicated: boolean;
  } {
    const incidentId = this.joinTokenIndex.get(joinToken);
    if (!incidentId) throw new IncidentError(404, 'invalid_join_token');
    const inc = this.getInternal(incidentId);
    this.assertActive(inc);

    const name = (input.name ?? '').trim();
    if (!name) throw new IncidentError(400, 'name_required');

    const now = Date.now();
    const doubleJoinBug = this.bugs.isEnabled('BUG-L1-DOUBLE-JOIN');

    if (!doubleJoinBug) {
      if (input.clientJoinKey) {
        const existingId = inc.joinKeys.get(input.clientJoinKey);
        if (existingId) {
          const existing = inc.participants.get(existingId);
          const token = inc.participantTokens.get(existingId);
          if (existing && token) {
            existing.lastSeenAt = now;
            return {
              incident: { ...inc.record },
              participant: { ...existing },
              participantToken: token,
              reviewToken: inc.reviewToken,
              deduplicated: true,
            };
          }
        }
      }
      const normName = name.toLowerCase();
      for (const p of inc.participants.values()) {
        if (
          p.leftAt === null &&
          p.name.toLowerCase() === normName &&
          p.role === input.role &&
          now - p.joinedAt <= DOUBLE_JOIN_DEDUP_MS
        ) {
          const token = inc.participantTokens.get(p.id);
          if (token) {
            if (input.clientJoinKey) inc.joinKeys.set(input.clientJoinKey, p.id);
            return {
              incident: { ...inc.record },
              participant: { ...p },
              participantToken: token,
              reviewToken: inc.reviewToken,
              deduplicated: true,
            };
          }
        }
      }
    }

    const participantId = makeId('prt');
    const participantToken = makeToken();
    const hasLoc =
      input.location &&
      Number.isFinite(input.location.latitude) &&
      Number.isFinite(input.location.longitude);

    const participant: Participant = {
      id: participantId,
      incidentId: inc.record.id,
      name,
      role: input.role,
      deviceMode: input.deviceMode === 'command' ? 'command' : 'field',
      isOwner: false,
      connected: true,
      joinedAt: now,
      leftAt: null,
      lastSeenAt: now,
      location: hasLoc ? { latitude: input.location!.latitude, longitude: input.location!.longitude } : null,
      locationUpdatedAt: hasLoc ? now : null,
      lastMovedAt: hasLoc ? now : null,
      stationaryAlert: false,
    };

    inc.participants.set(participantId, participant);
    inc.participantTokens.set(participantId, participantToken);
    if (input.clientJoinKey && !doubleJoinBug) inc.joinKeys.set(input.clientJoinKey, participantId);
    this.participantTokenIndex.set(participantToken, { incidentId: inc.record.id, participantId });

    this.appendAudit(
      inc,
      'participant.joined',
      { id: participant.id, name: participant.name, role: participant.role },
      `${participant.name} (${AGENCY_LABELS[participant.role]}) joined`,
      { deviceMode: participant.deviceMode, hasLocation: Boolean(hasLoc) },
    );

    this.hooks.onPatch?.(inc.record.id, { type: 'participant', payload: { ...participant } });
    return {
      incident: { ...inc.record },
      participant: { ...participant },
      participantToken,
      reviewToken: inc.reviewToken,
      deduplicated: false,
    };
  }

  resolveToken(token: string | undefined | null): TokenResolution | null {
    if (!token) return null;
    const ownerIncId = this.ownerTokenIndex.get(token);
    if (ownerIncId) {
      const inc = this.incidents.get(ownerIncId);
      if (inc) return { kind: 'owner', incidentId: ownerIncId, participantId: inc.record.ownerParticipantId };
    }
    const pEntry = this.participantTokenIndex.get(token);
    if (pEntry) return { kind: 'participant', incidentId: pEntry.incidentId, participantId: pEntry.participantId };
    const reviewIncId = this.reviewTokenIndex.get(token);
    if (reviewIncId) return { kind: 'review', incidentId: reviewIncId };
    return null;
  }

  getParticipant(incidentId: string, participantId: string): Participant | undefined {
    return this.incidents.get(incidentId)?.participants.get(participantId);
  }

  getIncidentRecord(incidentId: string): IncidentRecord | undefined {
    const inc = this.incidents.get(incidentId);
    return inc ? { ...inc.record } : undefined;
  }

  isDeviceAuthorized(incidentId: string, deviceId: string, allDevices: DeviceInfo[]): boolean {
    const inc = this.incidents.get(incidentId);
    if (!inc || inc.record.status !== 'active') return false;
    if (inc.record.assignedDroneIds.includes(deviceId)) return true;
    const info = allDevices.find((d) => d.id === deviceId);
    if (info?.type === 'dock' && info.droneId && inc.record.assignedDroneIds.includes(info.droneId)) {
      return true;
    }
    return false;
  }

  getStateBundle(incidentId: string, resolution: TokenResolution, allDevices: DeviceInfo[]): IncidentStateBundle {
    const inc = this.getInternal(incidentId);
    const self = resolution.participantId ? inc.participants.get(resolution.participantId) : undefined;
    const assignedSet = new Set(inc.record.assignedDroneIds);
    const devices = allDevices.filter(
      (d) => (d.type === 'drone' && assignedSet.has(d.id)) || (d.type === 'dock' && d.droneId && assignedSet.has(d.droneId)),
    );
    const messages = self
      ? inc.messages.filter((m) => isMessageVisibleTo(m, self)).map((m) => ({ ...m, deliveredTo: [...m.deliveredTo], ackedBy: [...m.ackedBy] }))
      : [];

    if (self && inc.record.status === 'active') {
      this.markEligibleMessagesDelivered(inc, self);
    }

    return {
      incident: { ...inc.record },
      selfParticipantId: self?.id ?? null,
      roleMode: inc.record.status === 'closed' || resolution.kind === 'review' ? 'readonly_reviewer' : 'live_participant',
      participants: Array.from(inc.participants.values()).map((p) => ({ ...p })),
      annotations: inc.annotations.map((a) => ({ ...a })),
      messages,
      observations: inc.observations.map((o) => ({ ...o })),
      droneRequests: inc.droneRequests.map((r) => ({ ...r })),
      recentEvents: inc.timeline.slice(-100).map((e) => ({ ...e })),
      devices,
    };
  }

  markConnected(incidentId: string, participantId: string, socketId: string): void {
    const inc = this.incidents.get(incidentId);
    if (!inc) return;
    const p = inc.participants.get(participantId);
    if (!p || p.leftAt !== null) return;
    let set = inc.sockets.get(participantId);
    if (!set) {
      set = new Set();
      inc.sockets.set(participantId, set);
    }
    const wasEmpty = set.size === 0;
    set.add(socketId);
    const now = Date.now();
    const becameConnected = !p.connected || wasEmpty;
    p.connected = true;
    p.lastSeenAt = now;

    if (becameConnected && inc.record.status === 'active') {
      const lastEvt = inc.lastConnectEventAt.get(participantId) ?? 0;
      if (now - lastEvt >= 1000 && inc.record.latestSeq > 1) {
        inc.lastConnectEventAt.set(participantId, now);
        this.appendAudit(inc, 'participant.connected', { id: p.id, name: p.name, role: p.role }, `${p.name} connected`);
      }
      this.markEligibleMessagesDelivered(inc, p);
      this.hooks.onPatch?.(inc.record.id, { type: 'participant', payload: { ...p } });
    }
  }

  markDisconnected(incidentId: string, participantId: string, socketId: string): void {
    const inc = this.incidents.get(incidentId);
    if (!inc) return;
    const p = inc.participants.get(participantId);
    if (!p) return;
    const set = inc.sockets.get(participantId);
    if (set) {
      set.delete(socketId);
      if (set.size > 0) return;
    }
    const now = Date.now();
    p.connected = false;
    p.lastSeenAt = now;
    if (inc.record.status === 'active' && p.leftAt === null) {
      const lastEvt = inc.lastDisconnectEventAt.get(participantId) ?? 0;
      if (now - lastEvt >= 1000) {
        inc.lastDisconnectEventAt.set(participantId, now);
        this.appendAudit(inc, 'participant.disconnected', { id: p.id, name: p.name, role: p.role }, `${p.name} disconnected`);
      }
      this.hooks.onPatch?.(inc.record.id, { type: 'participant', payload: { ...p } });
    }
  }

  private markEligibleMessagesDelivered(inc: InternalIncident, participant: Participant): void {
    for (const msg of inc.messages) {
      if (!isMessageVisibleTo(msg, participant)) continue;
      if (!msg.deliveredTo.includes(participant.id)) {
        msg.deliveredTo.push(participant.id);
        this.hooks.onPatch?.(inc.record.id, {
          type: 'message',
          payload: { ...msg, deliveredTo: [...msg.deliveredTo], ackedBy: [...msg.ackedBy] },
          scope: msg.scope,
          targetRole: msg.targetRole,
          targetParticipantId: msg.targetParticipantId,
          senderParticipantId: msg.sender.id,
        });
      }
    }
  }

  syncSince(incidentId: string, participantId: string, lastSeq: number): {
    latestSeq: number;
    events: AuditEvent[];
    messages: IncidentMessage[];
    annotations: SpatialAnnotation[];
    participants: Participant[];
    droneRequests: DroneViewRequest[];
    observations: FieldObservation[];
  } {
    const inc = this.getInternal(incidentId);
    const p = inc.participants.get(participantId);
    if (p && inc.record.status === 'active') {
      p.lastSeenAt = Date.now();
      this.markEligibleMessagesDelivered(inc, p);
    }
    return {
      latestSeq: inc.record.latestSeq,
      events: inc.timeline.filter((e) => e.seq > lastSeq),
      messages: p ? inc.messages.filter((m) => isMessageVisibleTo(m, p)) : [],
      annotations: inc.annotations.slice(),
      participants: Array.from(inc.participants.values()),
      droneRequests: inc.droneRequests.slice(),
      observations: inc.observations.slice(),
    };
  }

  updateLocation(incidentId: string, participantId: string, location: GeoPoint): Participant {
    const inc = this.getInternal(incidentId);
    this.assertActive(inc);
    const p = inc.participants.get(participantId);
    if (!p) throw new IncidentError(404, 'participant_not_found');
    if (!Number.isFinite(location.latitude) || !Number.isFinite(location.longitude)) {
      throw new IncidentError(400, 'invalid_location');
    }
    const now = Date.now();
    const prev = p.location;
    p.location = {
      latitude: location.latitude,
      longitude: location.longitude,
      ...(location.altitude !== undefined ? { altitude: location.altitude } : {}),
    };
    p.locationUpdatedAt = now;
    p.lastSeenAt = now;
    const movedM = prev ? haversineDistanceM(prev, p.location) : Infinity;
    if (movedM >= STATIONARY_MOVE_M) {
      p.lastMovedAt = now;
      p.stationaryAlert = false;
    }
    if (!prev) {
      this.appendAudit(
        inc,
        'participant.location_updated',
        { id: p.id, name: p.name, role: p.role },
        `${p.name} shared position`,
        { location: p.location },
        { coordinates: p.location, label: p.name },
      );
    }
    this.hooks.onPatch?.(inc.record.id, { type: 'participant', payload: { ...p } });
    return { ...p };
  }

  checkStationaryParticipants(now = Date.now()): void {
    for (const inc of this.incidents.values()) {
      if (inc.record.status !== 'active') continue;
      for (const p of inc.participants.values()) {
        if (
          p.leftAt === null &&
          p.connected &&
          p.deviceMode === 'field' &&
          p.location !== null &&
          p.lastMovedAt !== null &&
          !p.stationaryAlert &&
          now - p.lastMovedAt >= this.stationaryThresholdMs
        ) {
          p.stationaryAlert = true;
          this.appendAudit(
            inc,
            'participant.stationary_alert',
            { id: p.id, name: p.name, role: p.role },
            `No movement detected for ${p.name}`,
            { idleMs: now - p.lastMovedAt, location: p.location },
            { coordinates: p.location, label: p.name },
          );
          this.hooks.onPatch?.(inc.record.id, { type: 'participant', payload: { ...p } });
        }
      }
    }
  }

  leaveIncident(incidentId: string, participantId: string): void {
    const inc = this.getInternal(incidentId);
    this.assertActive(inc);
    const p = inc.participants.get(participantId);
    if (!p) throw new IncidentError(404, 'participant_not_found');
    const now = Date.now();
    p.leftAt = now;
    p.connected = false;
    p.lastSeenAt = now;
    this.appendAudit(inc, 'participant.left', { id: p.id, name: p.name, role: p.role }, `${p.name} left incident`);
    this.hooks.onPatch?.(inc.record.id, { type: 'participant', payload: { ...p } });
  }

  createAnnotation(incidentId: string, participantId: string, input: CreateAnnotationInput): {
    annotation: SpatialAnnotation;
    supersededId?: string;
    duplicates?: SpatialAnnotation[];
  } {
    const inc = this.getInternal(incidentId);
    this.assertActive(inc);
    const p = inc.participants.get(participantId);
    if (!p) throw new IncidentError(404, 'participant_not_found');

    const label = (input.label ?? '').trim();
    if (!label) throw new IncidentError(400, 'label_required');
    if (!input.geometry || !input.geometry.type) throw new IncidentError(400, 'geometry_required');

    const markerDupBug = this.bugs.isEnabled('BUG-L3-MARKER-FANOUT-DUP');
    if (input.clientAnnId && !markerDupBug) {
      const existing = inc.annotationClientIds.get(input.clientAnnId);
      if (existing) {
        return { annotation: { ...existing }, supersededId: existing.supersedesId };
      }
    }

    const now = Date.now();
    let version = 1;
    let superseded: SpatialAnnotation | undefined;

    if (input.supersedesId) {
      const old = inc.annotations.find((a) => a.id === input.supersedesId);
      if (old) {
        version = old.version + 1;
        superseded = old;
        if (!markerDupBug) {
          old.status = 'superseded';
          old.updatedAt = now;
        }
      }
    }

    const ann: SpatialAnnotation = {
      id: makeId('ann'),
      incidentId: inc.record.id,
      kind: input.kind,
      ...(input.category ? { category: input.category } : {}),
      label,
      ...(input.notes ? { notes: input.notes } : {}),
      ...(input.assignedTeam ? { assignedTeam: input.assignedTeam } : {}),
      geometry: input.geometry,
      version,
      ...(superseded ? { supersedesId: superseded.id } : {}),
      status: 'active',
      createdBy: { id: p.id, name: p.name, role: p.role },
      createdAt: now,
      updatedAt: now,
    };

    inc.annotations.push(ann);
    if (input.clientAnnId && !markerDupBug) inc.annotationClientIds.set(input.clientAnnId, ann);

    const refPoint =
      ann.geometry.type === 'Point' ? ann.geometry.coordinates : ann.geometry.coordinates[0];

    this.appendAudit(
      inc,
      superseded ? 'annotation.superseded' : 'annotation.created',
      { id: p.id, name: p.name, role: p.role },
      superseded ? `Updated boundary: ${ann.label} (v${ann.version})` : `Added ${ann.kind.replace(/_/g, ' ')}: ${ann.label}`,
      { annotationId: ann.id, version: ann.version, supersedesId: superseded?.id, kind: ann.kind },
      { annotationId: ann.id, coordinates: refPoint, label: ann.label },
    );

    if (markerDupBug) {
      const cloned: SpatialAnnotation = {
        ...ann,
        id: `${ann.id}-dup`,
      };
      inc.annotations.push(cloned);
      const batch = superseded ? [superseded, ann, cloned] : [ann, cloned];
      this.hooks.onPatch?.(inc.record.id, { type: 'annotations', payload: batch.map((a) => ({ ...a })) });
      return { annotation: { ...ann }, supersededId: superseded?.id, duplicates: [cloned] };
    }

    const batch = superseded ? [superseded, ann] : [ann];
    this.hooks.onPatch?.(inc.record.id, { type: 'annotations', payload: batch.map((a) => ({ ...a })) });
    return { annotation: { ...ann }, supersededId: superseded?.id };
  }

  resolveAnnotation(incidentId: string, participantId: string, annId: string): SpatialAnnotation {
    const inc = this.getInternal(incidentId);
    this.assertActive(inc);
    const p = inc.participants.get(participantId);
    if (!p) throw new IncidentError(404, 'participant_not_found');
    const ann = inc.annotations.find((a) => a.id === annId);
    if (!ann) throw new IncidentError(404, 'annotation_not_found');
    ann.status = 'resolved';
    ann.updatedAt = Date.now();
    this.appendAudit(
      inc,
      'annotation.resolved',
      { id: p.id, name: p.name, role: p.role },
      `Resolved: ${ann.label}`,
      { annotationId: ann.id },
      { annotationId: ann.id, label: ann.label },
    );
    this.hooks.onPatch?.(inc.record.id, { type: 'annotation', payload: { ...ann } });
    return { ...ann };
  }

  sendMessage(incidentId: string, participantId: string, input: SendMessageInput): { message: IncidentMessage; deduplicated: boolean } {
    const inc = this.getInternal(incidentId);
    this.assertActive(inc);
    const p = inc.participants.get(participantId);
    if (!p) throw new IncidentError(404, 'participant_not_found');

    const text = (input.text ?? '').trim();
    if (!text) throw new IncidentError(400, 'text_required');
    const clientMsgId = (input.clientMsgId ?? '').trim() || makeId('cmsg');

    const existing = inc.messageClientIds.get(clientMsgId);
    if (existing) {
      return { message: { ...existing, deliveredTo: [...existing.deliveredTo], ackedBy: [...existing.ackedBy] }, deduplicated: true };
    }

    const scope: MessageScope = input.scope ?? 'everyone';
    const priority: MessagePriority = input.priority ?? 'normal';
    const now = Date.now();
    const sender = { id: p.id, name: p.name, role: p.role };

    const deliveredTo = eligibleRecipientIds(
      { scope, targetRole: input.targetRole, targetParticipantId: input.targetParticipantId, sender },
      inc.participants.values(),
      true,
    );

    const msg: IncidentMessage = {
      id: makeId('msg'),
      clientMsgId,
      incidentId: inc.record.id,
      seq: inc.record.latestSeq + 1,
      scope,
      ...(scope === 'team' && input.targetRole ? { targetRole: input.targetRole } : {}),
      ...(scope === 'direct' && input.targetParticipantId ? { targetParticipantId: input.targetParticipantId } : {}),
      priority,
      text,
      sender,
      createdAt: now,
      ...(input.contextRef ? { contextRef: input.contextRef } : {}),
      deliveredTo,
      ackedBy: [],
    };

    inc.messages.push(msg);
    inc.messageClientIds.set(clientMsgId, msg);

    const evt = this.appendAudit(
      inc,
      'message.sent',
      sender,
      priority === 'urgent_order' ? `Urgent order: ${text}` : `${scope === 'everyone' ? 'Broadcast' : scope === 'team' ? `Team (${input.targetRole})` : 'Direct'}: ${text}`,
      { messageId: msg.id, scope, priority, targetRole: msg.targetRole, targetParticipantId: msg.targetParticipantId },
      input.contextRef,
    );
    msg.seq = evt.seq;

    this.hooks.onPatch?.(inc.record.id, {
      type: 'message',
      payload: { ...msg, deliveredTo: [...msg.deliveredTo], ackedBy: [...msg.ackedBy] },
      scope: msg.scope,
      targetRole: msg.targetRole,
      targetParticipantId: msg.targetParticipantId,
      senderParticipantId: sender.id,
    });
    return { message: { ...msg, deliveredTo: [...msg.deliveredTo], ackedBy: [...msg.ackedBy] }, deduplicated: false };
  }

  ackMessage(incidentId: string, participantId: string, msgId: string): IncidentMessage {
    const inc = this.getInternal(incidentId);
    this.assertActive(inc);
    const p = inc.participants.get(participantId);
    if (!p) throw new IncidentError(404, 'participant_not_found');
    const msg = inc.messages.find((m) => m.id === msgId);
    if (!msg) throw new IncidentError(404, 'message_not_found');

    if (!msg.deliveredTo.includes(p.id)) msg.deliveredTo.push(p.id);
    if (!msg.ackedBy.includes(p.id)) {
      msg.ackedBy.push(p.id);
      this.appendAudit(
        inc,
        'message.acknowledged',
        { id: p.id, name: p.name, role: p.role },
        `${p.name} acknowledged: ${msg.text.slice(0, 60)}`,
        { messageId: msg.id, priority: msg.priority },
        msg.contextRef,
      );
      this.hooks.onPatch?.(inc.record.id, {
        type: 'message',
        payload: { ...msg, deliveredTo: [...msg.deliveredTo], ackedBy: [...msg.ackedBy] },
        scope: msg.scope,
        targetRole: msg.targetRole,
        targetParticipantId: msg.targetParticipantId,
        senderParticipantId: msg.sender.id,
      });
    }
    return { ...msg, deliveredTo: [...msg.deliveredTo], ackedBy: [...msg.ackedBy] };
  }

  createObservation(incidentId: string, participantId: string, input: CreateObservationInput): {
    observation: FieldObservation;
    annotation?: SpatialAnnotation;
  } {
    const inc = this.getInternal(incidentId);
    this.assertActive(inc);
    const p = inc.participants.get(participantId);
    if (!p) throw new IncidentError(404, 'participant_not_found');

    const caption = (input.caption ?? '').trim();
    if (!caption) throw new IncidentError(400, 'caption_required');
    if (
      !input.coordinates ||
      !Number.isFinite(input.coordinates.latitude) ||
      !Number.isFinite(input.coordinates.longitude)
    ) {
      throw new IncidentError(400, 'coordinates_required');
    }
    if (input.mediaDataUrl && input.mediaDataUrl.length > MAX_MEDIA_DATA_URL_LEN) {
      throw new IncidentError(400, 'media_too_large');
    }

    const clientObsId = (input.clientObsId ?? '').trim() || makeId('cobs');
    const existing = inc.observationClientIds.get(clientObsId);
    if (existing) {
      const ann = existing.annotationId ? inc.annotations.find((a) => a.id === existing.annotationId) : undefined;
      return { observation: { ...existing }, ...(ann ? { annotation: { ...ann } } : {}) };
    }

    let createdAnnotation: SpatialAnnotation | undefined;
    if (input.createPin !== false) {
      const res = this.createAnnotation(incidentId, participantId, {
        kind: 'pin',
        category: input.category,
        label: caption,
        geometry: { type: 'Point', coordinates: input.coordinates },
      });
      createdAnnotation = res.annotation;
    }

    const obs: FieldObservation = {
      id: makeId('obs'),
      clientObsId,
      incidentId: inc.record.id,
      caption,
      category: input.category ?? 'general',
      coordinates: input.coordinates,
      ...(input.mediaDataUrl ? { mediaDataUrl: input.mediaDataUrl } : {}),
      ...(input.sourceDeviceId ? { sourceDeviceId: input.sourceDeviceId } : {}),
      createdBy: { id: p.id, name: p.name, role: p.role },
      createdAt: Date.now(),
      ...(createdAnnotation ? { annotationId: createdAnnotation.id } : {}),
    };

    inc.observations.push(obs);
    inc.observationClientIds.set(clientObsId, obs);
    this.appendAudit(
      inc,
      'observation.shared',
      { id: p.id, name: p.name, role: p.role },
      `Shared observation: ${caption}`,
      { observationId: obs.id, hasMedia: Boolean(obs.mediaDataUrl), sourceDeviceId: obs.sourceDeviceId },
      { observationId: obs.id, annotationId: createdAnnotation?.id, coordinates: obs.coordinates, label: caption },
    );
    this.hooks.onPatch?.(inc.record.id, { type: 'observation', payload: { ...obs } });
    return { observation: { ...obs }, ...(createdAnnotation ? { annotation: { ...createdAnnotation } } : {}) };
  }

  recommendDrone(incidentId: string, coordinates: GeoPoint): string | null {
    const inc = this.incidents.get(incidentId);
    if (!inc || inc.record.assignedDroneIds.length === 0) return null;
    let bestId: string | null = null;
    let bestScore = Infinity;

    for (const droneId of inc.record.assignedDroneIds) {
      const cache = this.droneCache.get(droneId);
      if (!cache || cache.lat === undefined || cache.lon === undefined) {
        if (bestId === null) bestId = droneId;
        continue;
      }
      const dist = haversineDistanceM({ latitude: cache.lat, longitude: cache.lon }, coordinates);
      const batteryPenalty = (cache.battery ?? 100) <= 20 ? 5000 : 0;
      const score = dist + batteryPenalty;
      if (score < bestScore) {
        bestScore = score;
        bestId = droneId;
      }
    }
    return bestId;
  }

  createDroneRequest(incidentId: string, participantId: string, input: CreateDroneRequestInput): DroneViewRequest {
    const inc = this.getInternal(incidentId);
    this.assertActive(inc);
    const p = inc.participants.get(participantId);
    if (!p) throw new IncidentError(404, 'participant_not_found');
    if (
      !input.coordinates ||
      !Number.isFinite(input.coordinates.latitude) ||
      !Number.isFinite(input.coordinates.longitude)
    ) {
      throw new IncidentError(400, 'coordinates_required');
    }

    const now = Date.now();
    const recommendedDroneId = this.recommendDrone(incidentId, input.coordinates);
    const req: DroneViewRequest = {
      id: makeId('dreq'),
      incidentId: inc.record.id,
      requester: { id: p.id, name: p.name, role: p.role },
      mode: input.mode === 'watch_me' ? 'watch_me' : 'inspect_point',
      coordinates: input.coordinates,
      note: (input.note ?? '').trim() || (input.mode === 'watch_me' ? 'Watch my position' : 'Inspect marked location'),
      recommendedDroneId,
      assignedDroneId: null,
      status: 'pending',
      createdAt: now,
      updatedAt: now,
    };

    inc.droneRequests.push(req);
    this.appendAudit(
      inc,
      'drone_request.created',
      { id: p.id, name: p.name, role: p.role },
      `Requested drone view: ${req.note}`,
      { droneRequestId: req.id, mode: req.mode, recommendedDroneId },
      { droneRequestId: req.id, coordinates: req.coordinates, label: req.note },
    );
    this.hooks.onPatch?.(inc.record.id, { type: 'drone_request', payload: { ...req } });
    return { ...req };
  }

  updateDroneRequest(
    incidentId: string,
    participantId: string,
    reqId: string,
    patch: { status: DroneRequestStatus; assignedDroneId?: string },
  ): DroneViewRequest {
    const inc = this.getInternal(incidentId);
    this.assertActive(inc);
    const p = inc.participants.get(participantId);
    if (!p) throw new IncidentError(404, 'participant_not_found');
    const req = inc.droneRequests.find((r) => r.id === reqId);
    if (!req) throw new IncidentError(404, 'drone_request_not_found');

    const canPilot = p.isOwner || p.role === 'drone_ops' || p.role === 'command';
    const isRequesterResolve = req.requester.id === p.id && patch.status === 'resolved';
    if (!canPilot && !isRequesterResolve) {
      throw new IncidentError(403, 'forbidden');
    }

    req.status = patch.status;
    if (patch.assignedDroneId !== undefined) req.assignedDroneId = patch.assignedDroneId;
    req.updatedAt = Date.now();
    this.appendAudit(
      inc,
      'drone_request.updated',
      { id: p.id, name: p.name, role: p.role },
      `Drone request ${req.status.replace('_', ' ')}${req.assignedDroneId ? ` (${req.assignedDroneId})` : ''}`,
      { droneRequestId: req.id, status: req.status, assignedDroneId: req.assignedDroneId },
      { droneRequestId: req.id, deviceId: req.assignedDroneId ?? undefined, coordinates: req.coordinates },
    );
    this.hooks.onPatch?.(inc.record.id, { type: 'drone_request', payload: { ...req } });
    return { ...req };
  }

  buildSitRep(incidentId: string, allDevices: DeviceInfo[]): SitRepDigest {
    const inc = this.getInternal(incidentId);
    const now = Date.now();
    const activeParticipantsByRole: Partial<Record<AgencyRole, number>> = {};
    let disconnectedCount = 0;

    for (const p of inc.participants.values()) {
      if (p.leftAt !== null) continue;
      if (p.connected) {
        activeParticipantsByRole[p.role] = (activeParticipantsByRole[p.role] ?? 0) + 1;
      } else {
        disconnectedCount += 1;
      }
    }

    const activeUrgentOrders = inc.messages.filter((m) => m.priority === 'urgent_order');
    const activeHazardsAndZones = inc.annotations.filter((a) => a.status === 'active');
    const airborneDrones = inc.record.assignedDroneIds
      .map((id) => {
        const cache = this.droneCache.get(id);
        const info = allDevices.find((d) => d.id === id);
        return {
          id,
          name: info?.name ?? id,
          status: cache?.status ?? ('standby' as FlightStatus),
          battery: cache?.battery ?? 100,
          height: cache?.height ?? 0,
        };
      })
      .filter((d) => d.status !== 'standby' || d.height > 0);

    const milestoneTypes = new Set<AuditEventType>([
      'incident.started',
      'incident.ownership_transferred',
      'incident.closed',
      'annotation.created',
      'annotation.superseded',
      'drone.alert',
    ]);
    const keyMilestones = inc.timeline
      .filter((e) => milestoneTypes.has(e.type) || (e.type === 'message.sent' && e.payload.priority === 'urgent_order'))
      .slice(-15);

    return {
      incident: { ...inc.record },
      generatedAt: now,
      elapsedSeconds: Math.max(0, Math.floor(((inc.record.endedAt ?? now) - inc.record.startedAt) / 1000)),
      activeParticipantsByRole,
      disconnectedCount,
      activeUrgentOrders: activeUrgentOrders.map((m) => ({ ...m, deliveredTo: [...m.deliveredTo], ackedBy: [...m.ackedBy] })),
      activeHazardsAndZones: activeHazardsAndZones.map((a) => ({ ...a })),
      airborneDrones,
      keyMilestones,
    };
  }

  handover(incidentId: string, caller: TokenResolution, targetParticipantId: string): {
    incident: IncidentRecord;
    newOwnerId: string;
    newOwnerToken: string;
  } {
    const inc = this.getInternal(incidentId);
    this.assertActive(inc);
    const isAuthorized = caller.kind === 'owner' || caller.participantId === inc.record.ownerParticipantId;
    if (!isAuthorized) throw new IncidentError(403, 'owner_required');

    const prevOwner = inc.participants.get(inc.record.ownerParticipantId);
    const nextOwner = inc.participants.get(targetParticipantId);
    if (!nextOwner || nextOwner.leftAt !== null) throw new IncidentError(404, 'target_participant_not_found');

    if (prevOwner) prevOwner.isOwner = false;
    nextOwner.isOwner = true;
    inc.record.ownerParticipantId = nextOwner.id;

    // Rotate owner token
    this.ownerTokenIndex.delete(inc.ownerToken);
    const newOwnerToken = makeToken();
    inc.ownerToken = newOwnerToken;
    this.ownerTokenIndex.set(newOwnerToken, inc.record.id);

    this.appendAudit(
      inc,
      'incident.ownership_transferred',
      prevOwner ? { id: prevOwner.id, name: prevOwner.name, role: prevOwner.role } : { id: 'system', name: 'System', role: 'system' },
      `Ownership transferred to ${nextOwner.name}`,
      { previousOwnerId: prevOwner?.id ?? null, newOwnerId: nextOwner.id },
    );

    if (prevOwner) this.hooks.onPatch?.(inc.record.id, { type: 'participant', payload: { ...prevOwner } });
    this.hooks.onPatch?.(inc.record.id, { type: 'participant', payload: { ...nextOwner } });
    this.hooks.onPatch?.(inc.record.id, { type: 'incident', payload: { ...inc.record } });
    this.hooks.onPatch?.(inc.record.id, {
      type: 'handover_token',
      payload: { ownerToken: newOwnerToken },
      scope: 'direct',
      targetParticipantId: nextOwner.id,
    });

    return { incident: { ...inc.record }, newOwnerId: nextOwner.id, newOwnerToken };
  }

  closeIncident(incidentId: string, caller: TokenResolution): { incident: IncidentRecord; reviewToken: string } {
    const inc = this.getInternal(incidentId);
    this.assertActive(inc);
    const isAuthorized = caller.kind === 'owner' || caller.participantId === inc.record.ownerParticipantId;
    if (!isAuthorized) throw new IncidentError(403, 'owner_required');

    const now = Date.now();
    const owner = inc.participants.get(inc.record.ownerParticipantId);
    inc.record.status = 'closed';
    inc.record.endedAt = now;

    this.appendAudit(
      inc,
      'incident.closed',
      owner ? { id: owner.id, name: owner.name, role: owner.role } : { id: 'system', name: 'System', role: 'system' },
      `Incident ended: ${inc.record.title}`,
      { durationSeconds: Math.round((now - inc.record.startedAt) / 1000) },
    );

    const archive: IncidentReviewBundle = {
      incident: structuredClone(inc.record),
      participants: structuredClone(Array.from(inc.participants.values())),
      annotations: structuredClone(inc.annotations),
      messages: structuredClone(inc.messages),
      observations: structuredClone(inc.observations),
      droneRequests: structuredClone(inc.droneRequests),
      timeline: structuredClone(inc.timeline),
      keyframes: structuredClone(inc.keyframes),
    };
    inc.frozenArchive = deepFreeze(archive);

    this.hooks.onClosed?.(inc.record.id, { ...inc.record });
    return { incident: { ...inc.record }, reviewToken: inc.reviewToken };
  }

  getReviewBundle(incidentId: string): IncidentReviewBundle {
    const inc = this.getInternal(incidentId);
    const base: IncidentReviewBundle =
      inc.frozenArchive ?? {
        incident: { ...inc.record },
        participants: Array.from(inc.participants.values()),
        annotations: inc.annotations.slice(),
        messages: inc.messages.slice(),
        observations: inc.observations.slice(),
        droneRequests: inc.droneRequests.slice(),
        timeline: inc.timeline.slice(),
        keyframes: inc.keyframes.slice(),
      };

    if (this.bugs.isEnabled('BUG-L3-RECONNECT-LOST-AUDIT')) {
      const corruptedTimeline = base.timeline
        .filter((e) => e.type !== 'message.acknowledged')
        .map((e) => ({ ...e, actor: { ...e.actor } }));
      if (corruptedTimeline.length >= 3) {
        const tail = corruptedTimeline.slice(-3).reverse();
        corruptedTimeline.splice(corruptedTimeline.length - 3, 3, ...tail);
      }
      const userIdx = corruptedTimeline.findIndex((e) => e.type === 'participant.joined' || e.type === 'message.sent');
      if (userIdx >= 0) {
        corruptedTimeline[userIdx] = {
          ...corruptedTimeline[userIdx],
          actor: { id: 'unknown', name: 'Unknown', role: 'system' },
        };
      }
      return {
        ...base,
        timeline: corruptedTimeline,
      };
    }

    return base;
  }

  onTelemetryPublish(msg: PublishMessage): void {
    const parsed = parseTopic(msg.topic);
    if (!parsed) return;
    const { deviceId, attribute } = parsed;
    const payload = msg.payload as Record<string, unknown> | null;
    if (!payload || typeof payload !== 'object') return;

    const cache = this.droneCache.get(deviceId) ?? {};
    if (attribute === 'global_position') {
      const p = (payload as unknown as GlobalPositionPayload).position;
      if (p) {
        cache.lat = p.latitude;
        cache.lon = p.longitude;
        cache.height = p.height;
      }
    } else if (attribute === 'attitude') {
      cache.yaw = (payload as unknown as AttitudePayload).yaw;
    } else if (attribute === 'battery') {
      cache.battery = (payload as unknown as BatteryPayload).percent;
    } else if (attribute === 'flight_status') {
      const fs = (payload as unknown as FlightStatusPayload).flight_status;
      cache.status = fs;
      for (const inc of this.incidents.values()) {
        if (inc.record.status !== 'active' || !inc.record.assignedDroneIds.includes(deviceId)) continue;
        const prev = inc.droneStates.get(deviceId);
        if (prev !== undefined && prev !== fs) {
          this.appendAudit(
            inc,
            'drone.state_changed',
            { id: deviceId, name: deviceId, role: 'system' },
            `${deviceId} changed state: ${prev} -> ${fs}`,
            { deviceId, from: prev, to: fs },
            { deviceId },
          );
        }
        inc.droneStates.set(deviceId, fs);
      }
    } else if (attribute === 'alerts') {
      const alert = payload as unknown as AlertPayload;
      for (const inc of this.incidents.values()) {
        if (inc.record.status !== 'active' || !inc.record.assignedDroneIds.includes(deviceId)) continue;
        this.appendAudit(
          inc,
          'drone.alert',
          { id: deviceId, name: deviceId, role: 'system' },
          alert.message || `${deviceId} alert: ${alert.code}`,
          { deviceId, code: alert.code, level: alert.level },
          { deviceId },
        );
      }
    }
    this.droneCache.set(deviceId, cache);

    const now = Date.now();
    for (const inc of this.incidents.values()) {
      if (inc.record.status !== 'active' || !inc.record.assignedDroneIds.includes(deviceId)) continue;
      if (now - inc.lastKeyframeAt < 1000) continue;
      if (inc.keyframes.length >= MAX_KEYFRAMES) continue;
      inc.lastKeyframeAt = now;

      const drones: TrajectoryKeyframe['drones'] = {};
      for (const dId of inc.record.assignedDroneIds) {
        const c = this.droneCache.get(dId);
        if (c && c.lat !== undefined && c.lon !== undefined) {
          drones[dId] = {
            lat: c.lat,
            lon: c.lon,
            height: c.height ?? 0,
            yaw: c.yaw ?? 0,
            battery: c.battery ?? 100,
            status: c.status ?? 'standby',
          };
        }
      }
      const participants: TrajectoryKeyframe['participants'] = {};
      for (const p of inc.participants.values()) {
        if (p.location) {
          participants[p.id] = { lat: p.location.latitude, lon: p.location.longitude, connected: p.connected };
        }
      }
      inc.keyframes.push({ timestamp: now, drones, participants });
    }
  }
}
