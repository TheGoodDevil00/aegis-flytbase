import { io, type Socket } from 'socket.io-client';
import {
  CLIENT_EVENTS,
  INCIDENT_SOCKET_EVENTS,
  RUNTIME_FLAGS_EVENT,
  type BugId,
  type WildcardTelemetryEnvelope,
} from '@cockpit/protocol';

export type SocketStatus = 'disconnected' | 'connecting' | 'connected' | 'reconnecting';

type Handler = (payload: unknown) => void;
type WildcardHandler = (env: WildcardTelemetryEnvelope) => void;

const SERVER_KICK_RETRY_MS = 1000;
const REJECTED_RETRY_MS = 2000;

export class SocketClient {
  status: SocketStatus = 'disconnected';

  private socket: Socket | null = null;
  private handlers = new Map<string, Set<Handler>>();
  private eventHandlers = new Map<string, Set<Handler>>();
  private deviceHandlers = new Map<string, Set<WildcardHandler>>();
  private statusListeners = new Set<(s: SocketStatus) => void>();
  private flagsListeners = new Set<(flags: BugId[]) => void>();
  private activeIncidentToken: string | null = null;
  private reconnectTimers = new Set<ReturnType<typeof setTimeout>>();

  private scheduleReconnect(socket: Socket, delayMs: number): void {
    const timer = setTimeout(() => {
      this.reconnectTimers.delete(timer);
      if (this.socket === socket && !socket.connected) socket.connect();
    }, delayMs);
    this.reconnectTimers.add(timer);
  }

  private clearReconnectTimers(): void {
    for (const t of this.reconnectTimers) clearTimeout(t);
    this.reconnectTimers.clear();
  }

  connect(url: string, orgId: string, extraAuth?: Record<string, unknown>): void {
    if (this.socket) this.disconnect();
    this.setStatus('connecting');
    const auth = extraAuth ? { 'org-id': orgId, ...extraAuth } : { 'org-id': orgId };
    this.activeIncidentToken = typeof extraAuth?.incidentToken === 'string' ? extraAuth.incidentToken : null;
    const socket = io(url, {
      auth,
      reconnection: true,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 5000,
    });
    this.socket = socket;

    socket.on('connect', () => {
      this.clearReconnectTimers();
      this.setStatus('connected');
      for (const topic of this.handlers.keys()) {
        socket.emit(CLIENT_EVENTS.SUBSCRIBE, { topic });
      }
      for (const key of this.deviceHandlers.keys()) {
        const [dOrg, dId] = key.split('/');
        if (dOrg && dId) socket.emit(CLIENT_EVENTS.SUBSCRIBE_DEVICE, { orgId: dOrg, deviceId: dId });
      }
      if (this.activeIncidentToken) {
        socket.emit(INCIDENT_SOCKET_EVENTS.JOIN_ROOM, { token: this.activeIncidentToken });
      }
    });

    socket.on('connect_error', () => {
      this.setStatus('reconnecting');
      // A middleware rejection (server refusing connections) leaves the socket inactive:
      // socket.io will not retry by itself, so we re-kick it after a pause.
      if (!socket.active) {
        this.scheduleReconnect(socket, REJECTED_RETRY_MS);
      }
    });

    socket.on('disconnect', (reason: string) => {
      if (reason === 'io client disconnect') {
        this.setStatus('disconnected');
        return;
      }
      this.setStatus('reconnecting');
      // socket.io does not auto-reconnect after a server-side disconnect; we do.
      if (reason === 'io server disconnect') {
        this.scheduleReconnect(socket, SERVER_KICK_RETRY_MS);
      }
    });

    socket.io.on('reconnect_failed', () => this.setStatus('disconnected'));

    socket.onAny((event: string, payload: unknown) => {
      if (event === CLIENT_EVENTS.DEVICE_TELEMETRY) {
        if (!payload || typeof payload !== 'object') return;
        const env = payload as WildcardTelemetryEnvelope;
        if (!env.orgId || !env.deviceId) return;
        const key = `${env.orgId}/${env.deviceId}`;
        const set = this.deviceHandlers.get(key);
        if (set) {
          for (const h of set) h(env);
        }
        return;
      }
      if (event === RUNTIME_FLAGS_EVENT && Array.isArray(payload)) {
        for (const l of this.flagsListeners) l(payload as BugId[]);
        return;
      }
      const evSet = this.eventHandlers.get(event);
      if (evSet) {
        for (const h of evSet) h(payload);
      }
      const set = this.handlers.get(event);
      if (set) {
        for (const h of set) h(payload);
      }
    });
  }

  disconnect(): void {
    this.clearReconnectTimers();
    this.activeIncidentToken = null;
    if (this.socket) {
      this.socket.removeAllListeners();
      this.socket.disconnect();
      this.socket = null;
    }
    this.setStatus('disconnected');
  }

  onStatus(cb: (s: SocketStatus) => void): () => void {
    this.statusListeners.add(cb);
    return () => {
      this.statusListeners.delete(cb);
    };
  }

  onRuntimeFlags(cb: (flags: BugId[]) => void): () => void {
    this.flagsListeners.add(cb);
    return () => {
      this.flagsListeners.delete(cb);
    };
  }

  /** Listen to server-pushed events without emitting Subscribe. */
  onEvent(event: string, handler: Handler): () => void {
    let set = this.eventHandlers.get(event);
    if (!set) {
      set = new Set();
      this.eventHandlers.set(event, set);
    }
    set.add(handler);
    return () => {
      const current = this.eventHandlers.get(event);
      if (!current) return;
      current.delete(handler);
      if (current.size === 0) this.eventHandlers.delete(event);
    };
  }

  /** Ref-counted: Subscribe is sent on the first handler, Unsubscribe on the last. */
  subscribe(topic: string, handler: Handler): () => void {
    let set = this.handlers.get(topic);
    if (!set) {
      set = new Set();
      this.handlers.set(topic, set);
      if (this.socket?.connected) this.socket.emit(CLIENT_EVENTS.SUBSCRIBE, { topic });
    }
    set.add(handler);
    return () => {
      const current = this.handlers.get(topic);
      if (!current) return;
      current.delete(handler);
      if (current.size === 0) {
        this.handlers.delete(topic);
        if (this.socket?.connected) this.socket.emit(CLIENT_EVENTS.UNSUBSCRIBE, { topic });
      }
    };
  }

  /** Subscribe to all standard and dynamic telemetry attributes for a device. */
  subscribeDevice(orgId: string, deviceId: string, handler: WildcardHandler): () => void {
    const key = `${orgId}/${deviceId}`;
    let set = this.deviceHandlers.get(key);
    if (!set) {
      set = new Set();
      this.deviceHandlers.set(key, set);
      if (this.socket?.connected) this.socket.emit(CLIENT_EVENTS.SUBSCRIBE_DEVICE, { orgId, deviceId });
    }
    set.add(handler);
    return () => {
      const current = this.deviceHandlers.get(key);
      if (!current) return;
      current.delete(handler);
      if (current.size === 0) {
        this.deviceHandlers.delete(key);
        if (this.socket?.connected) this.socket.emit(CLIENT_EVENTS.UNSUBSCRIBE_DEVICE, { orgId, deviceId });
      }
    };
  }

  joinIncidentRoom(token: string, ack?: (res: unknown) => void): void {
    this.activeIncidentToken = token;
    if (this.socket?.connected) {
      this.socket.emit(INCIDENT_SOCKET_EVENTS.JOIN_ROOM, { token }, ack);
    }
  }

  leaveIncidentRoom(): void {
    this.activeIncidentToken = null;
    if (this.socket?.connected) {
      this.socket.emit(INCIDENT_SOCKET_EVENTS.LEAVE_ROOM);
    }
  }

  syncIncidentSince<T = unknown>(lastSeq: number): Promise<T | null> {
    return new Promise((resolve) => {
      if (!this.socket?.connected) return resolve(null);
      const timer = setTimeout(() => resolve(null), 4000);
      this.socket.emit(INCIDENT_SOCKET_EVENTS.SYNC_SINCE, { lastSeq }, (res: T) => {
        clearTimeout(timer);
        resolve(res);
      });
    });
  }

  private setStatus(s: SocketStatus) {
    if (this.status === s) return;
    this.status = s;
    for (const l of this.statusListeners) l(s);
  }
}

export const socketClient = new SocketClient();
