import { create } from 'zustand';
import type {
  AgencyRole,
  AnnotationGeometry,
  AnnotationKind,
  AuditEvent,
  BugId,
  ContextRef,
  DroneRequestStatus,
  DroneViewRequest,
  FieldObservation,
  GeoPoint,
  IncidentMessage,
  IncidentRecord,
  IncidentStateBundle,
  MessagePriority,
  MessageScope,
  Participant,
  PinCategory,
  SitRepDigest,
  SpatialAnnotation,
} from '@cockpit/protocol';
import { ApiError, apiFetch } from '../api/client';
import { socketClient } from '../socket/socket-client';

export interface IncidentSession {
  incidentId: string;
  participantToken: string;
  ownerToken?: string;
  reviewToken?: string;
  participantId: string;
  joinToken?: string;
}

export interface OutboxItem {
  id: string;
  kind: 'message' | 'annotation' | 'ack' | 'location' | 'observation' | 'drone_request' | 'resolve_annotation';
  endpoint: string;
  method?: 'POST' | 'PATCH';
  body: unknown;
  createdAt: number;
}

export type MapToolMode =
  | 'select'
  | 'pin'
  | 'no_go_line'
  | 'hazard_zone'
  | 'search_sector'
  | 'staging_point'
  | 'set_my_position'
  | 'request_drone';

const SESSION_PREFIX = 'aegis:session:';
const OUTBOX_PREFIX = 'aegis:outbox:';

export function saveIncidentSession(session: IncidentSession): void {
  try {
    sessionStorage.setItem(`${SESSION_PREFIX}${session.incidentId}`, JSON.stringify(session));
  } catch {
    // ignore storage errors
  }
}

export function loadIncidentSession(incidentId: string): IncidentSession | null {
  try {
    const raw = sessionStorage.getItem(`${SESSION_PREFIX}${incidentId}`);
    if (!raw) return null;
    return JSON.parse(raw) as IncidentSession;
  } catch {
    return null;
  }
}

function persistOutbox(incidentId: string | undefined, items: OutboxItem[]): void {
  if (!incidentId) return;
  try {
    if (items.length === 0) sessionStorage.removeItem(`${OUTBOX_PREFIX}${incidentId}`);
    else sessionStorage.setItem(`${OUTBOX_PREFIX}${incidentId}`, JSON.stringify(items));
  } catch {
    // ignore storage errors
  }
}

function loadOutbox(incidentId: string): OutboxItem[] {
  try {
    const raw = sessionStorage.getItem(`${OUTBOX_PREFIX}${incidentId}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as OutboxItem[]) : [];
  } catch {
    return [];
  }
}

function makeClientId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
}

function isRetryableFailure(err: unknown): boolean {
  if (!(err instanceof ApiError)) return true;
  return err.status >= 500 || err.status === 429 || err.status === 408;
}

export interface IncidentStoreState {
  session: IncidentSession | null;
  incident: IncidentRecord | null;
  selfParticipantId: string | null;
  isOwner: boolean;
  participants: Participant[];
  annotations: SpatialAnnotation[];
  messages: IncidentMessage[];
  observations: FieldObservation[];
  droneRequests: DroneViewRequest[];
  recentEvents: AuditEvent[];
  sitrep: SitRepDigest | null;
  outbox: OutboxItem[];
  lowBandwidthMode: boolean;
  desktopLayoutMode: 'map' | 'split' | 'video';
  mobileActiveTab: 'map' | 'video' | 'comms' | 'drones' | 'people';
  mapTool: {
    mode: MapToolMode;
    draftPoints: GeoPoint[];
    supersedesId?: string;
  };
  pendingMapFocus: { lat: number; lon: number; seq: number } | null;
  queuedMessageIds: Set<string>;
  closedNotice: boolean;
  __runtimeFlags: Set<BugId>;

  setSession: (session: IncidentSession | null) => void;
  setRuntimeFlags: (flags: BugId[]) => void;
  hydrateFromBundle: (bundle: IncidentStateBundle) => void;
  applyPatch: (patch: { type: string; payload: unknown }) => void;
  appendAuditEvent: (event: AuditEvent) => void;
  markClosed: (incident?: IncidentRecord) => void;
  setSitrep: (digest: SitRepDigest | null) => void;
  setLowBandwidthMode: (enabled: boolean) => void;
  setDesktopLayoutMode: (mode: 'map' | 'split' | 'video') => void;
  setMobileActiveTab: (tab: 'map' | 'video' | 'comms' | 'drones' | 'people') => void;
  setMapToolMode: (mode: MapToolMode, supersedesId?: string) => void;
  setSupersedesId: (supersedesId?: string) => void;
  addDraftPoint: (pt: GeoPoint) => void;
  popDraftPoint: () => void;
  clearDraftPoints: () => void;
  focusCoordinates: (pt: GeoPoint) => void;

  sendMessage: (input: {
    scope: MessageScope;
    targetRole?: AgencyRole;
    targetParticipantId?: string;
    priority?: MessagePriority;
    text: string;
    contextRef?: ContextRef;
  }) => Promise<void>;
  ackMessage: (msgId: string) => Promise<void>;
  createAnnotation: (input: {
    kind: AnnotationKind;
    category?: PinCategory;
    label: string;
    notes?: string;
    assignedTeam?: AgencyRole;
    geometry: AnnotationGeometry;
    supersedesId?: string;
  }) => Promise<SpatialAnnotation | null>;
  resolveAnnotation: (annId: string) => Promise<void>;
  updateMyLocation: (pt: GeoPoint) => Promise<void>;
  createObservation: (input: {
    caption: string;
    category: PinCategory;
    coordinates: GeoPoint;
    mediaDataUrl?: string;
    sourceDeviceId?: string;
  }) => Promise<void>;
  createDroneRequest: (input: { mode: 'inspect_point' | 'watch_me'; coordinates: GeoPoint; note: string }) => Promise<void>;
  updateDroneRequest: (reqId: string, status: DroneRequestStatus, assignedDroneId?: string) => Promise<void>;
  flushOutboxAndSync: () => Promise<void>;
  reset: () => void;
}

let flushInFlight = false;

export const useIncidentStore = create<IncidentStoreState>((set, get) => ({
  session: null,
  incident: null,
  selfParticipantId: null,
  isOwner: false,
  participants: [],
  annotations: [],
  messages: [],
  observations: [],
  droneRequests: [],
  recentEvents: [],
  sitrep: null,
  outbox: [],
  lowBandwidthMode: false,
  desktopLayoutMode: 'map',
  mobileActiveTab: 'map',
  mapTool: { mode: 'select', draftPoints: [] },
  pendingMapFocus: null,
  queuedMessageIds: new Set<string>(),
  closedNotice: false,
  __runtimeFlags: new Set<BugId>(),

  setSession(session) {
    if (!session) {
      set({ session: null, outbox: [], queuedMessageIds: new Set() });
      return;
    }
    const restored = loadOutbox(session.incidentId);
    const queued = new Set(restored.filter((r) => r.kind === 'message').map((r) => r.id));
    set({ session, outbox: restored, queuedMessageIds: queued });
  },

  setRuntimeFlags(flags) {
    set({ __runtimeFlags: new Set(flags) });
  },

  hydrateFromBundle(bundle) {
    const self = bundle.participants.find((p) => p.id === bundle.selfParticipantId);
    const sortedEvents = [...bundle.recentEvents].sort((a, b) => a.seq - b.seq).slice(-150);
    set((s) => {
      let nextSession = s.session;
      if (self && !self.isOwner && s.session?.ownerToken) {
        nextSession = { ...s.session };
        delete nextSession.ownerToken;
        saveIncidentSession(nextSession);
      }
      return {
        session: nextSession,
        incident: bundle.incident,
        selfParticipantId: bundle.selfParticipantId,
        isOwner: Boolean(self?.isOwner),
        participants: bundle.participants,
        annotations: bundle.annotations,
        messages: bundle.messages,
        observations: bundle.observations,
        droneRequests: bundle.droneRequests,
        recentEvents: sortedEvents,
        closedNotice: bundle.incident.status === 'closed',
      };
    });
  },

  applyPatch(patch) {
    if (patch.type === 'handover_token') {
      const tokenObj = patch.payload as { ownerToken?: string };
      const cur = get().session;
      if (cur && tokenObj.ownerToken) {
        const updated: IncidentSession = { ...cur, ownerToken: tokenObj.ownerToken };
        saveIncidentSession(updated);
        set({ session: updated, isOwner: true });
      }
      return;
    }

    set((s) => {
      switch (patch.type) {
        case 'incident': {
          const inc = patch.payload as IncidentRecord;
          const stillOwner = s.selfParticipantId ? inc.ownerParticipantId === s.selfParticipantId : s.isOwner;
          let nextSession = s.session;
          if (!stillOwner && s.session?.ownerToken) {
            nextSession = { ...s.session };
            delete nextSession.ownerToken;
            saveIncidentSession(nextSession);
          }
          return {
            session: nextSession,
            incident: inc,
            isOwner: stillOwner,
            closedNotice: inc.status === 'closed',
          };
        }
        case 'participant': {
          const p = patch.payload as Participant;
          const idx = s.participants.findIndex((x) => x.id === p.id);
          const participants =
            idx >= 0 ? s.participants.map((x) => (x.id === p.id ? p : x)) : [...s.participants, p];
          const isSelf = p.id === s.selfParticipantId;
          let nextSession = s.session;
          if (isSelf && !p.isOwner && s.session?.ownerToken) {
            nextSession = { ...s.session };
            delete nextSession.ownerToken;
            saveIncidentSession(nextSession);
          }
          return {
            session: nextSession,
            participants,
            isOwner: isSelf ? p.isOwner : s.isOwner,
          };
        }
        case 'annotation': {
          const a = patch.payload as SpatialAnnotation;
          const idx = s.annotations.findIndex((x) => x.id === a.id);
          const annotations =
            idx >= 0 ? s.annotations.map((x) => (x.id === a.id ? a : x)) : [...s.annotations, a];
          return { annotations };
        }
        case 'annotations': {
          const batch = patch.payload as SpatialAnnotation[];
          const byId = new Map(s.annotations.map((a) => [a.id, a]));
          for (const a of batch) byId.set(a.id, a);
          return { annotations: Array.from(byId.values()) };
        }
        case 'message': {
          const m = patch.payload as IncidentMessage;
          const byClient = s.messages.findIndex(
            (x) => x.id === m.id || Boolean(m.clientMsgId && x.clientMsgId === m.clientMsgId),
          );
          const messages =
            byClient >= 0 ? s.messages.map((x, i) => (i === byClient ? m : x)) : [...s.messages, m];
          const queued = new Set(s.queuedMessageIds);
          if (m.clientMsgId) queued.delete(m.clientMsgId);
          return { messages, queuedMessageIds: queued };
        }
        case 'observation': {
          const o = patch.payload as FieldObservation;
          const idx = s.observations.findIndex(
            (x) => x.id === o.id || Boolean(o.clientObsId && x.clientObsId === o.clientObsId),
          );
          const observations =
            idx >= 0 ? s.observations.map((x, i) => (i === idx ? o : x)) : [...s.observations, o];
          return { observations };
        }
        case 'drone_request': {
          const r = patch.payload as DroneViewRequest;
          const idx = s.droneRequests.findIndex((x) => x.id === r.id);
          const droneRequests =
            idx >= 0 ? s.droneRequests.map((x) => (x.id === r.id ? r : x)) : [...s.droneRequests, r];
          return { droneRequests };
        }
        default:
          return {};
      }
    });
  },

  appendAuditEvent(event) {
    set((s) => {
      if (s.recentEvents.some((e) => e.id === event.id)) return {};
      const nextInc = s.incident && event.seq > s.incident.latestSeq ? { ...s.incident, latestSeq: event.seq } : s.incident;
      const merged = [...s.recentEvents, event].sort((a, b) => a.seq - b.seq).slice(-150);
      return {
        recentEvents: merged,
        incident: nextInc,
      };
    });
  },

  markClosed(incident) {
    set((s) => ({
      incident: incident ?? (s.incident ? { ...s.incident, status: 'closed', endedAt: Date.now() } : null),
      closedNotice: true,
    }));
  },

  setSitrep(sitrep) {
    set({ sitrep });
  },

  setLowBandwidthMode(lowBandwidthMode) {
    set({ lowBandwidthMode });
  },

  setDesktopLayoutMode(desktopLayoutMode) {
    set({ desktopLayoutMode });
  },

  setMobileActiveTab(mobileActiveTab) {
    set({ mobileActiveTab });
  },

  setMapToolMode(mode, supersedesId) {
    set({ mapTool: { mode, draftPoints: [], supersedesId } });
  },

  setSupersedesId(supersedesId) {
    set((s) => ({ mapTool: { ...s.mapTool, supersedesId } }));
  },

  addDraftPoint(pt) {
    set((s) => ({ mapTool: { ...s.mapTool, draftPoints: [...s.mapTool.draftPoints, pt] } }));
  },

  popDraftPoint() {
    set((s) => ({ mapTool: { ...s.mapTool, draftPoints: s.mapTool.draftPoints.slice(0, -1) } }));
  },

  clearDraftPoints() {
    set((s) => ({ mapTool: { ...s.mapTool, draftPoints: [] } }));
  },

  focusCoordinates(pt) {
    set((s) => ({
      pendingMapFocus: { lat: pt.latitude, lon: pt.longitude, seq: (s.pendingMapFocus?.seq ?? 0) + 1 },
    }));
  },

  async sendMessage(input) {
    const { session, incident, selfParticipantId, participants } = get();
    if (!session || !incident || incident.status === 'closed') return;
    const clientMsgId = makeClientId('cmsg');
    const endpoint = `/api/incidents/${incident.id}/messages`;
    const body = { ...input, clientMsgId };
    const self = participants.find((p) => p.id === selfParticipantId);

    const offline =
      (typeof navigator !== 'undefined' && navigator.onLine === false) ||
      socketClient.status !== 'connected';

    const enqueue = () => {
      const optimistic: IncidentMessage = {
        id: `queued-${clientMsgId}`,
        clientMsgId,
        incidentId: incident.id,
        seq: incident.latestSeq + 1,
        scope: input.scope,
        targetRole: input.targetRole,
        targetParticipantId: input.targetParticipantId,
        priority: input.priority ?? 'normal',
        text: input.text,
        sender: self ? { id: self.id, name: self.name, role: self.role } : { id: selfParticipantId ?? 'me', name: 'Me', role: 'fire' },
        createdAt: Date.now(),
        contextRef: input.contextRef,
        deliveredTo: [],
        ackedBy: [],
      };
      set((s) => {
        const queued = new Set(s.queuedMessageIds);
        queued.add(clientMsgId);
        const nextOutbox: OutboxItem[] = [
          ...s.outbox,
          { id: clientMsgId, kind: 'message', endpoint, method: 'POST', body, createdAt: Date.now() },
        ];
        persistOutbox(session.incidentId, nextOutbox);
        return {
          messages: [...s.messages, optimistic],
          queuedMessageIds: queued,
          outbox: nextOutbox,
        };
      });
    };

    if (offline) {
      enqueue();
      return;
    }

    try {
      const res = await apiFetch<{ message: IncidentMessage }>(endpoint, {
        method: 'POST',
        body,
        token: session.participantToken,
      });
      get().applyPatch({ type: 'message', payload: res.message });
    } catch (err) {
      if (isRetryableFailure(err)) enqueue();
      else throw err;
    }
  },

  async ackMessage(msgId) {
    const { session, incident, selfParticipantId, __runtimeFlags } = get();
    if (!session || !incident || !selfParticipantId) return;

    // Deliberate toggleable defect: optimistic local ack without persisting to backend.
    if (__runtimeFlags.has('BUG-L1-OPTIMISTIC-ACK-LIE')) {
      set((s) => ({
        messages: s.messages.map((m) =>
          m.id === msgId && !m.ackedBy.includes(selfParticipantId)
            ? { ...m, ackedBy: [...m.ackedBy, selfParticipantId] }
            : m,
        ),
      }));
      return;
    }

    const endpoint = `/api/incidents/${incident.id}/messages/${msgId}/ack`;
    const enqueueAck = () => {
      set((s) => {
        const nextOutbox: OutboxItem[] = [
          ...s.outbox,
          { id: makeClientId('ack'), kind: 'ack', endpoint, method: 'POST', body: {}, createdAt: Date.now() },
        ];
        persistOutbox(session.incidentId, nextOutbox);
        return { outbox: nextOutbox };
      });
    };
    const offline =
      (typeof navigator !== 'undefined' && navigator.onLine === false) ||
      socketClient.status !== 'connected';
    if (offline) {
      enqueueAck();
      return;
    }
    try {
      const res = await apiFetch<{ message: IncidentMessage }>(endpoint, {
        method: 'POST',
        body: {},
        token: session.participantToken,
      });
      get().applyPatch({ type: 'message', payload: res.message });
    } catch (err) {
      if (isRetryableFailure(err)) enqueueAck();
    }
  },

  async createAnnotation(input) {
    const { session, incident } = get();
    if (!session || !incident || incident.status === 'closed') return null;
    const clientAnnId = makeClientId('cann');
    const endpoint = `/api/incidents/${incident.id}/annotations`;
    const body = { ...input, clientAnnId };
    const enqueueAnn = () => {
      set((s) => {
        const nextOutbox: OutboxItem[] = [
          ...s.outbox,
          { id: clientAnnId, kind: 'annotation', endpoint, method: 'POST', body, createdAt: Date.now() },
        ];
        persistOutbox(session.incidentId, nextOutbox);
        return { outbox: nextOutbox };
      });
    };
    const offline =
      (typeof navigator !== 'undefined' && navigator.onLine === false) ||
      socketClient.status !== 'connected';
    if (offline) {
      enqueueAnn();
      return null;
    }
    try {
      const res = await apiFetch<{ annotation: SpatialAnnotation }>(endpoint, {
        method: 'POST',
        body,
        token: session.participantToken,
      });
      get().applyPatch({ type: 'annotation', payload: res.annotation });
      return res.annotation;
    } catch (err) {
      if (isRetryableFailure(err)) enqueueAnn();
      return null;
    }
  },

  async resolveAnnotation(annId) {
    const { session, incident } = get();
    if (!session || !incident || incident.status === 'closed') return;
    const endpoint = `/api/incidents/${incident.id}/annotations/${annId}/resolve`;
    const enqueueResolve = () => {
      set((s) => {
        const nextOutbox: OutboxItem[] = [
          ...s.outbox,
          { id: makeClientId('res'), kind: 'resolve_annotation', endpoint, method: 'PATCH', body: {}, createdAt: Date.now() },
        ];
        persistOutbox(session.incidentId, nextOutbox);
        return { outbox: nextOutbox };
      });
    };
    const offline =
      (typeof navigator !== 'undefined' && navigator.onLine === false) ||
      socketClient.status !== 'connected';
    if (offline) {
      enqueueResolve();
      return;
    }
    try {
      const res = await apiFetch<{ annotation: SpatialAnnotation }>(endpoint, {
        method: 'PATCH',
        token: session.participantToken,
      });
      get().applyPatch({ type: 'annotation', payload: res.annotation });
    } catch (err) {
      if (isRetryableFailure(err)) enqueueResolve();
      else throw err;
    }
  },

  async updateMyLocation(pt) {
    const { session, incident } = get();
    if (!session || !incident || incident.status === 'closed') return;
    const endpoint = `/api/incidents/${incident.id}/location`;
    try {
      const res = await apiFetch<{ participant: Participant }>(endpoint, {
        method: 'POST',
        body: pt,
        token: session.participantToken,
      });
      get().applyPatch({ type: 'participant', payload: res.participant });
    } catch (err) {
      if (isRetryableFailure(err)) {
        set((s) => {
          const nextOutbox: OutboxItem[] = [
            ...s.outbox,
            { id: makeClientId('loc'), kind: 'location', endpoint, method: 'POST', body: pt, createdAt: Date.now() },
          ];
          persistOutbox(session.incidentId, nextOutbox);
          return { outbox: nextOutbox };
        });
      }
    }
  },

  async createObservation(input) {
    const { session, incident } = get();
    if (!session || !incident || incident.status === 'closed') return;
    const clientObsId = makeClientId('cobs');
    const endpoint = `/api/incidents/${incident.id}/observations`;
    const body = { ...input, clientObsId };
    const enqueueObs = () => {
      set((s) => {
        const nextOutbox: OutboxItem[] = [
          ...s.outbox,
          { id: clientObsId, kind: 'observation', endpoint, method: 'POST', body, createdAt: Date.now() },
        ];
        persistOutbox(session.incidentId, nextOutbox);
        return { outbox: nextOutbox };
      });
    };
    const offline =
      (typeof navigator !== 'undefined' && navigator.onLine === false) ||
      socketClient.status !== 'connected';
    if (offline) {
      enqueueObs();
      return;
    }
    try {
      const res = await apiFetch<{ observation: FieldObservation; annotation?: SpatialAnnotation }>(endpoint, {
        method: 'POST',
        body,
        token: session.participantToken,
      });
      get().applyPatch({ type: 'observation', payload: res.observation });
      if (res.annotation) get().applyPatch({ type: 'annotation', payload: res.annotation });
    } catch (err) {
      if (isRetryableFailure(err)) enqueueObs();
      else throw err;
    }
  },

  async createDroneRequest(input) {
    const { session, incident } = get();
    if (!session || !incident || incident.status === 'closed') return;
    const endpoint = `/api/incidents/${incident.id}/drone-requests`;
    const enqueueReq = () => {
      set((s) => {
        const nextOutbox: OutboxItem[] = [
          ...s.outbox,
          { id: makeClientId('dreq'), kind: 'drone_request', endpoint, method: 'POST', body: input, createdAt: Date.now() },
        ];
        persistOutbox(session.incidentId, nextOutbox);
        return { outbox: nextOutbox };
      });
    };
    const offline =
      (typeof navigator !== 'undefined' && navigator.onLine === false) ||
      socketClient.status !== 'connected';
    if (offline) {
      enqueueReq();
      return;
    }
    try {
      const res = await apiFetch<{ droneRequest: DroneViewRequest }>(endpoint, {
        method: 'POST',
        body: input,
        token: session.participantToken,
      });
      get().applyPatch({ type: 'drone_request', payload: res.droneRequest });
    } catch (err) {
      if (isRetryableFailure(err)) enqueueReq();
      else throw err;
    }
  },

  async updateDroneRequest(reqId, status, assignedDroneId) {
    const { session, incident } = get();
    if (!session || !incident || incident.status === 'closed') return;
    const res = await apiFetch<{ droneRequest: DroneViewRequest }>(
      `/api/incidents/${incident.id}/drone-requests/${reqId}`,
      {
        method: 'PATCH',
        body: { status, assignedDroneId },
        token: session.participantToken,
      },
    );
    get().applyPatch({ type: 'drone_request', payload: res.droneRequest });
  },

  async flushOutboxAndSync() {
    if (flushInFlight) return;
    flushInFlight = true;
    try {
      const { session, incident, __runtimeFlags } = get();
      if (!session || !incident) return;

      type SyncPayload = {
        latestSeq: number;
        events: AuditEvent[];
        messages: IncidentMessage[];
        annotations: SpatialAnnotation[];
        participants: Participant[];
        droneRequests: DroneViewRequest[];
        observations: FieldObservation[];
      };

      let synced = await socketClient.syncIncidentSince<SyncPayload>(incident.latestSeq);
      if (!synced || !Array.isArray(synced.messages)) {
        try {
          const bundle = await apiFetch<IncidentStateBundle>(`/api/incidents/${encodeURIComponent(incident.id)}`, {
            token: session.participantToken,
          });
          synced = {
            latestSeq: bundle.incident.latestSeq,
            events: bundle.recentEvents,
            messages: bundle.messages,
            annotations: bundle.annotations,
            participants: bundle.participants,
            droneRequests: bundle.droneRequests,
            observations: bundle.observations,
          };
        } catch {
          synced = null;
        }
      }

      if (synced && Array.isArray(synced.messages)) {
        set((s) => {
          // Preserve still-queued optimistic messages so they don't vanish before outbox flushes.
          const serverClientIds = new Set(synced!.messages.map((m) => m.clientMsgId));
          const pendingOptimistic = s.messages.filter(
            (m) => s.queuedMessageIds.has(m.clientMsgId) && !serverClientIds.has(m.clientMsgId),
          );
          const mergedEvents = [
            ...s.recentEvents,
            ...synced!.events.filter((e) => !s.recentEvents.some((ex) => ex.id === e.id)),
          ]
            .sort((a, b) => a.seq - b.seq)
            .slice(-150);
          return {
            incident: s.incident ? { ...s.incident, latestSeq: Math.max(s.incident.latestSeq, synced!.latestSeq) } : s.incident,
            messages: [...synced!.messages, ...pendingOptimistic],
            annotations: synced!.annotations,
            participants: synced!.participants,
            droneRequests: synced!.droneRequests,
            observations: synced!.observations,
            recentEvents: mergedEvents,
          };
        });
      }

      const batch = get().outbox.slice();
      if (batch.length === 0) return;

      // Deliberate toggleable defect: discard offline outbox on reconnect without flushing.
      if (__runtimeFlags.has('BUG-L3-RECONNECT-LOST-OUTBOX')) {
        const discardedIds = new Set(batch.map((item) => item.id));
        set((s) => {
          const nextOutbox = s.outbox.filter((item) => !discardedIds.has(item.id));
          const stillQueued = new Set(nextOutbox.filter((r) => r.kind === 'message').map((r) => r.id));
          persistOutbox(session.incidentId, nextOutbox);
          return { outbox: nextOutbox, queuedMessageIds: stillQueued };
        });
        return;
      }

      const processedIds = new Set<string>();
      for (const item of batch) {
        try {
          const res = await apiFetch<Record<string, unknown>>(item.endpoint, {
            method: item.method ?? 'POST',
            body: item.body,
            token: session.participantToken,
          });
          if (res?.message) get().applyPatch({ type: 'message', payload: res.message });
          if (res?.annotation) get().applyPatch({ type: 'annotation', payload: res.annotation });
          if (res?.observation) get().applyPatch({ type: 'observation', payload: res.observation });
          if (res?.droneRequest) get().applyPatch({ type: 'drone_request', payload: res.droneRequest });
          if (res?.participant) get().applyPatch({ type: 'participant', payload: res.participant });
          processedIds.add(item.id);
        } catch (err) {
          if (!isRetryableFailure(err)) {
            processedIds.add(item.id);
          }
        }
      }
      set((s) => {
        const nextOutbox = s.outbox.filter((item) => !processedIds.has(item.id));
        const stillQueued = new Set(nextOutbox.filter((r) => r.kind === 'message').map((r) => r.id));
        persistOutbox(session.incidentId, nextOutbox);
        return { outbox: nextOutbox, queuedMessageIds: stillQueued };
      });
    } finally {
      flushInFlight = false;
    }
  },

  reset() {
    flushInFlight = false;
    set({
      session: null,
      incident: null,
      selfParticipantId: null,
      isOwner: false,
      participants: [],
      annotations: [],
      messages: [],
      observations: [],
      droneRequests: [],
      recentEvents: [],
      sitrep: null,
      outbox: [],
      lowBandwidthMode: false,
      desktopLayoutMode: 'map',
      mobileActiveTab: 'map',
      mapTool: { mode: 'select', draftPoints: [] },
      pendingMapFocus: null,
      queuedMessageIds: new Set(),
      closedNotice: false,
    });
  },
}));
