import type { Server as HttpServer } from 'node:http';
import { Server, type Socket } from 'socket.io';
import {
  CLIENT_EVENTS,
  INCIDENT_SOCKET_EVENTS,
  RUNTIME_FLAGS_EVENT,
  SIM_EVENTS,
  parseTopic,
} from '@cockpit/protocol';
import type {
  AuditEvent,
  Command,
  CommandAck,
  DeviceInfo,
  IncidentRecord,
  PublishMessage,
  WildcardTelemetryEnvelope,
} from '@cockpit/protocol';
import type { RetainedStore } from './retained.js';
import type { FaultController } from '../control/faults.js';
import type { BugRegistry } from '../bugs/registry.js';
import type { IncidentManager, IncidentPatch } from '../incidents/store.js';

export interface SocketDeps {
  simSharedSecret: string;
  corsOrigin: string[];
  retained: RetainedStore;
  onCommand: (cmd: Command) => Promise<CommandAck>;
  onSimStatus: (connected: boolean) => void;
  /** Set after construction so the controller can kick sockets through the hub. */
  faults?: () => FaultController | undefined;
  bugs?: BugRegistry;
  incidents?: IncidentManager;
  getDevices?: () => Promise<DeviceInfo[]>;
  onTelemetry?: (msg: PublishMessage) => void;
}

export interface SocketHub {
  io: Server;
  publish: (msg: PublishMessage) => void;
  kickClients: () => void;
  kickSimulator: () => void;
  emitIncidentPatch: (incidentId: string, patch: IncidentPatch) => void;
  emitIncidentAuditEvent: (incidentId: string, event: AuditEvent) => void;
  emitIncidentClosed: (incidentId: string, incident: IncidentRecord) => void;
  emitRuntimeFlags: (flags: string[]) => void;
}

export function attachSocket(httpServer: HttpServer, deps: SocketDeps): SocketHub {
  const origin = deps.corsOrigin.includes('*') ? '*' : deps.corsOrigin;
  const io = new Server(httpServer, { cors: { origin } });

  const faults = () => deps.faults?.();
  const deviceAllRoom = (orgId: string, deviceId: string) => `device-all:${orgId}/${deviceId}`;
  const incidentRoom = (incidentId: string) => `incident:${incidentId}`;
  const incidentRoleRoom = (incidentId: string, role: string) => `incident:${incidentId}:role:${role}`;
  const incidentParticipantRoom = (incidentId: string, participantId: string) =>
    `incident:${incidentId}:participant:${participantId}`;

  const socketIncidentSession = new WeakMap<Socket, { incidentId: string; participantId: string; denied?: boolean }>();
  const deniedSockets = new WeakSet<Socket>();

  const leaveAllIncidentRooms = (socket: Socket, incidentId: string) => {
    const prefix = `incident:${incidentId}`;
    for (const room of Array.from(socket.rooms)) {
      if (room === prefix || room.startsWith(`${prefix}:`)) {
        socket.leave(room);
      }
    }
  };

  const attachIncidentRoom = (socket: Socket, token: string): { ok: boolean; incidentId?: string; participantId?: string; error?: string } => {
    if (!deps.incidents) return { ok: false, error: 'incidents_unavailable' };
    const resolved = deps.incidents.resolveToken(token);
    if (!resolved || !resolved.participantId) {
      deniedSockets.add(socket);
      socket.emit(INCIDENT_SOCKET_EVENTS.CLOSED, { error: 'invalid_token' });
      return { ok: false, error: 'invalid_token' };
    }
    const inc = deps.incidents.getIncidentRecord(resolved.incidentId);
    if (!inc || inc.status === 'closed') {
      deniedSockets.add(socket);
      socket.emit(INCIDENT_SOCKET_EVENTS.CLOSED, { incidentId: resolved.incidentId, error: 'incident_closed' });
      return { ok: false, error: 'incident_closed' };
    }
    const participant = deps.incidents.getParticipant(resolved.incidentId, resolved.participantId);
    if (!participant || participant.leftAt !== null) {
      deniedSockets.add(socket);
      return { ok: false, error: 'participant_not_active' };
    }

    const prev = socketIncidentSession.get(socket);
    if (prev && (prev.incidentId !== resolved.incidentId || prev.participantId !== resolved.participantId)) {
      leaveAllIncidentRooms(socket, prev.incidentId);
      deps.incidents.markDisconnected(prev.incidentId, prev.participantId, socket.id);
    }

    deniedSockets.delete(socket);
    socket.join(incidentRoom(resolved.incidentId));
    socket.join(incidentRoleRoom(resolved.incidentId, participant.role));
    if (participant.role === 'command' || participant.isOwner) {
      socket.join(incidentRoleRoom(resolved.incidentId, 'command'));
    }
    socket.join(incidentParticipantRoom(resolved.incidentId, participant.id));
    socketIncidentSession.set(socket, { incidentId: resolved.incidentId, participantId: participant.id });
    deps.incidents.markConnected(resolved.incidentId, participant.id, socket.id);
    return { ok: true, incidentId: resolved.incidentId, participantId: participant.id };
  };

  const publish = (msg: PublishMessage) => {
    const f = faults();
    if (f?.shouldDrop(msg.topic)) return;
    if (!msg.topic.endsWith('/alerts')) deps.retained.set(msg.topic, msg.payload);
    deps.onTelemetry?.(msg);
    const parsed = parseTopic(msg.topic);
    const emit = () => {
      io.of('/').to(msg.topic).emit(msg.topic, msg.payload);
      if (parsed) {
        const envelope: WildcardTelemetryEnvelope = {
          topic: msg.topic,
          orgId: parsed.orgId,
          deviceId: parsed.deviceId,
          attribute: parsed.attribute,
          payload: msg.payload,
          serverTimestamp: Date.now(),
        };
        io.of('/').to(deviceAllRoom(parsed.orgId, parsed.deviceId)).emit(CLIENT_EVENTS.DEVICE_TELEMETRY, envelope);
      }
    };
    const delay = f?.delayFor() ?? 0;
    if (delay > 0) setTimeout(emit, delay);
    else emit();
  };

  io.of('/').use((_socket, next) => {
    if (faults()?.socketRefused()) return next(new Error('unavailable'));
    next();
  });

  io.of('/').on('connection', (socket) => {
    if (deps.bugs) {
      socket.emit(RUNTIME_FLAGS_EVENT, deps.bugs.activeIds());
    }

    const hasAuthToken = typeof socket.handshake.auth?.incidentToken === 'string' && socket.handshake.auth.incidentToken.length > 0;
    if (hasAuthToken && deps.incidents) {
      const res = attachIncidentRoom(socket, socket.handshake.auth.incidentToken as string);
      if (!res.ok) {
        deniedSockets.add(socket);
        socket.disconnect(true);
        return;
      }
    }

    socket.on(CLIENT_EVENTS.SUBSCRIBE, async ({ topic }: { topic: string }) => {
      if (typeof topic !== 'string' || deniedSockets.has(socket)) return;
      const session = socketIncidentSession.get(socket);
      const parsed = parseTopic(topic);
      if (session && parsed && deps.incidents) {
        const allDevices = deps.getDevices ? await deps.getDevices() : [];
        if (!deps.incidents.isDeviceAuthorized(session.incidentId, parsed.deviceId, allDevices)) {
          return;
        }
      }
      socket.join(topic);
      const last = deps.retained.get(topic);
      if (last !== undefined) socket.emit(topic, last);
    });

    socket.on(CLIENT_EVENTS.UNSUBSCRIBE, ({ topic }: { topic: string }) => {
      if (typeof topic === 'string') socket.leave(topic);
    });

    socket.on(CLIENT_EVENTS.SUBSCRIBE_DEVICE, async ({ orgId, deviceId }: { orgId: string; deviceId: string }) => {
      if (typeof orgId !== 'string' || typeof deviceId !== 'string' || deniedSockets.has(socket)) return;
      const session = socketIncidentSession.get(socket);
      if (session && deps.incidents) {
        const allDevices = deps.getDevices ? await deps.getDevices() : [];
        if (!deps.incidents.isDeviceAuthorized(session.incidentId, deviceId, allDevices)) {
          return;
        }
      }
      socket.join(deviceAllRoom(orgId, deviceId));
      const prefix = `${orgId}/${deviceId}/telemetry/`;
      const serverTimestamp = Date.now();
      for (const [t, payload] of deps.retained.entriesByPrefix(prefix)) {
        const parsed = parseTopic(t);
        if (!parsed) continue;
        const envelope: WildcardTelemetryEnvelope = {
          topic: t,
          orgId: parsed.orgId,
          deviceId: parsed.deviceId,
          attribute: parsed.attribute,
          payload,
          serverTimestamp,
        };
        socket.emit(CLIENT_EVENTS.DEVICE_TELEMETRY, envelope);
      }
    });

    socket.on(CLIENT_EVENTS.UNSUBSCRIBE_DEVICE, ({ orgId, deviceId }: { orgId: string; deviceId: string }) => {
      if (typeof orgId === 'string' && typeof deviceId === 'string') {
        socket.leave(deviceAllRoom(orgId, deviceId));
      }
    });

    socket.on(INCIDENT_SOCKET_EVENTS.JOIN_ROOM, (body: { token?: string }, ack?: (res: unknown) => void) => {
      const token = typeof body?.token === 'string' ? body.token : '';
      const res = attachIncidentRoom(socket, token);
      ack?.(res);
    });

    socket.on(INCIDENT_SOCKET_EVENTS.LEAVE_ROOM, () => {
      const session = socketIncidentSession.get(socket);
      if (!session) return;
      leaveAllIncidentRooms(socket, session.incidentId);
      deps.incidents?.markDisconnected(session.incidentId, session.participantId, socket.id);
      socketIncidentSession.delete(socket);
    });

    socket.on(INCIDENT_SOCKET_EVENTS.SYNC_SINCE, (body: { lastSeq?: number }, ack?: (res: unknown) => void) => {
      const session = socketIncidentSession.get(socket);
      if (!session || !deps.incidents) {
        ack?.({ error: 'not_joined' });
        return;
      }
      try {
        const lastSeq = typeof body?.lastSeq === 'number' && Number.isFinite(body.lastSeq) ? body.lastSeq : 0;
        ack?.(deps.incidents.syncSince(session.incidentId, session.participantId, lastSeq));
      } catch (e) {
        ack?.({ error: (e as Error).message });
      }
    });

    socket.on(CLIENT_EVENTS.COMMAND, async (cmd: Command, ack?: (a: CommandAck) => void) => {
      const reply = (a: CommandAck) => ack?.(a);
      if (deniedSockets.has(socket)) {
        return reply({ ok: false, error: 'unauthorized' });
      }
      if (!cmd || typeof cmd.deviceId !== 'string' || typeof cmd.type !== 'string') {
        return reply({ ok: false, error: 'invalid command' });
      }
      const session = socketIncidentSession.get(socket);
      if (session && deps.incidents) {
        const p = deps.incidents.getParticipant(session.incidentId, session.participantId);
        const canCommand = p && (p.isOwner || p.role === 'drone_ops' || p.role === 'command');
        if (!canCommand) {
          return reply({ ok: false, error: 'forbidden' });
        }
        const allDevices = deps.getDevices ? await deps.getDevices() : [];
        if (!deps.incidents.isDeviceAuthorized(session.incidentId, cmd.deviceId, allDevices)) {
          return reply({ ok: false, error: 'device_not_authorized' });
        }
      }
      reply(await deps.onCommand(cmd));
    });

    socket.on('disconnect', () => {
      const session = socketIncidentSession.get(socket);
      if (session && deps.incidents) {
        deps.incidents.markDisconnected(session.incidentId, session.participantId, socket.id);
      }
    });
  });

  const sim = io.of('/sim');
  sim.use((socket, next) => {
    if (socket.handshake.auth?.secret !== deps.simSharedSecret) return next(new Error('unauthorized'));
    if (faults()?.simRefused()) return next(new Error('unavailable'));
    next();
  });
  sim.on('connection', (socket) => {
    deps.onSimStatus(true);
    socket.on(SIM_EVENTS.PUBLISH, (msg: PublishMessage) => {
      if (msg && typeof msg.topic === 'string') publish(msg);
    });
    socket.on('disconnect', () => deps.onSimStatus(sim.sockets.size > 0));
  });

  const emitIncidentPatch = (incidentId: string, patch: IncidentPatch) => {
    const ns = io.of('/');
    if (patch.type === 'message' && patch.scope === 'team' && patch.targetRole) {
      let target = ns.to(incidentRoleRoom(incidentId, patch.targetRole)).to(incidentRoleRoom(incidentId, 'command'));
      if (patch.senderParticipantId) target = target.to(incidentParticipantRoom(incidentId, patch.senderParticipantId));
      target.emit(INCIDENT_SOCKET_EVENTS.STATE_PATCH, patch);
      return;
    }
    if ((patch.type === 'message' && patch.scope === 'direct') || patch.type === 'handover_token') {
      if (patch.targetParticipantId) {
        let target = ns.to(incidentParticipantRoom(incidentId, patch.targetParticipantId));
        if (patch.senderParticipantId) target = target.to(incidentParticipantRoom(incidentId, patch.senderParticipantId));
        target.emit(INCIDENT_SOCKET_EVENTS.STATE_PATCH, patch);
      }
      return;
    }
    ns.to(incidentRoom(incidentId)).emit(INCIDENT_SOCKET_EVENTS.STATE_PATCH, patch);
  };

  const emitIncidentAuditEvent = (incidentId: string, event: AuditEvent) => {
    io.of('/').to(incidentRoom(incidentId)).emit(INCIDENT_SOCKET_EVENTS.AUDIT_EVENT, event);
  };

  const emitIncidentClosed = (incidentId: string, incident: IncidentRecord) => {
    const ns = io.of('/');
    const room = incidentRoom(incidentId);
    ns.to(room).emit(INCIDENT_SOCKET_EVENTS.CLOSED, { incidentId, incident });
    // Remove external responder sockets from live telemetry rooms on closure
    for (const sock of ns.sockets.values()) {
      const session = socketIncidentSession.get(sock);
      if (session?.incidentId === incidentId) {
        for (const r of Array.from(sock.rooms)) {
          if (r !== sock.id && r !== room) sock.leave(r);
        }
      }
    }
  };

  const emitRuntimeFlags = (flags: string[]) => {
    io.of('/').emit(RUNTIME_FLAGS_EVENT, flags);
  };

  return {
    io,
    publish,
    kickClients: () => io.of('/').disconnectSockets(true),
    kickSimulator: () => sim.disconnectSockets(true),
    emitIncidentPatch,
    emitIncidentAuditEvent,
    emitIncidentClosed,
    emitRuntimeFlags,
  };
}
