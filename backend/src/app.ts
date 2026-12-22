import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import cors from 'cors';
import express from 'express';
import { RUNTIME_FLAGS_HEADER } from '@cockpit/protocol';
import type { BugId, Command, CommandAck, DeviceInfo } from '@cockpit/protocol';
import { BugRegistry } from './bugs/registry.js';
import { controlRouter } from './control/router.js';
import { FaultController } from './control/faults.js';
import { SimClient } from './control/sim-client.js';
import { VideoController } from './control/video.js';
import { incidentRouter } from './incidents/router.js';
import { IncidentManager } from './incidents/store.js';
import { RetainedStore } from './socket/retained.js';
import { attachSocket } from './socket/server.js';

export interface AppOptions {
  simSharedSecret: string;
  simUrl: string;
  corsOrigin: string[];
  orgId: string;
  videoApiUrl: string;
  videoRtspInternal: string;
  videoWhepPublicUrl: string;
  videoSampleFiles: string[];
  stationaryThresholdMs?: number;
}

const publicDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');

export function createApp(opts: AppOptions) {
  const app = express();
  const httpServer = createServer(app);
  const retained = new RetainedStore();
  const sim = new SimClient(opts.simUrl);
  const bugs = new BugRegistry();
  const incidents = new IncidentManager({
    bugs,
    stationaryThresholdMs: opts.stationaryThresholdMs,
  });
  const startedAt = Date.now();
  let simConnected = false;
  let faults: FaultController | undefined;

  const getDevicesSafe = async (): Promise<DeviceInfo[]> => {
    try {
      return await sim.devices();
    } catch {
      const retainedDevices = retained.get('devices');
      return Array.isArray(retainedDevices) ? (retainedDevices as DeviceInfo[]) : [];
    }
  };

  const hub = attachSocket(httpServer, {
    simSharedSecret: opts.simSharedSecret,
    corsOrigin: opts.corsOrigin,
    retained,
    onCommand: async (cmd: Command): Promise<CommandAck> => {
      try {
        return await sim.command(cmd);
      } catch (e) {
        return { ok: false, error: (e as Error).message };
      }
    },
    onSimStatus: (connected) => {
      simConnected = connected;
    },
    faults: () => faults,
    bugs,
    incidents,
    getDevices: getDevicesSafe,
    onTelemetry: (msg) => incidents.onTelemetryPublish(msg),
  });

  incidents.setHooks({
    onPatch: (incidentId, patch) => hub.emitIncidentPatch(incidentId, patch),
    onAuditEvent: (incidentId, event) => hub.emitIncidentAuditEvent(incidentId, event),
    onClosed: (incidentId, incident) => hub.emitIncidentClosed(incidentId, incident),
    onParticipantLeft: (incidentId, participantId) => hub.disconnectParticipant(incidentId, participantId),
  });
  incidents.startWatchers();
  bugs.onChange((active) => hub.emitRuntimeFlags(active));
  httpServer.on('close', () => {
    incidents.stopWatchers();
    hub.clearPendingDelays();
  });

  const video = new VideoController({
    apiUrl: opts.videoApiUrl,
    rtspInternal: opts.videoRtspInternal,
    whepPublicUrl: opts.videoWhepPublicUrl,
    sampleFiles: opts.videoSampleFiles,
    orgId: opts.orgId,
    publish: hub.publish,
  });

  faults = new FaultController({
    kickClients: hub.kickClients,
    kickSimulator: hub.kickSimulator,
    video,
    droneIds: async () => (await sim.devices()).filter((d) => d.type === 'drone').map((d) => d.id),
  });

  app.use(
    cors({
      origin: opts.corsOrigin.includes('*') ? '*' : opts.corsOrigin,
      exposedHeaders: [RUNTIME_FLAGS_HEADER],
    }),
  );
  app.use(express.json({ limit: '1mb' }));
  app.use((req, _res, next) => {
    if (req.method !== 'GET') {
      const ref = (req.get('referer') ?? '-').split('?')[0];
      console.log(`[backend] ${req.method} ${req.path} from ${req.ip} ua=${(req.get('user-agent') ?? '').slice(0, 40)} ref=${ref}`);
    }
    next();
  });

  app.get('/api/health', async (_req, res) => {
    res.json({
      status: 'ok',
      simulator: simConnected ? 'connected' : 'disconnected',
      video: (await video.isUp()) ? 'up' : 'down',
      uptime: Math.round((Date.now() - startedAt) / 1000),
    });
  });

  app.get('/api/devices', async (_req, res) => {
    try {
      const devices = await sim.devices();
      res.json({ devices, orgId: opts.orgId });
    } catch (e) {
      res.status(502).json({ error: (e as Error).message });
    }
  });

  app.use('/api/control', controlRouter(sim, video, faults));
  app.use('/api/incidents', incidentRouter(incidents, sim, bugs));

  app.get('/api/dev/bugs', (_req, res) => {
    res.json(bugs.list());
  });

  app.post('/api/dev/bugs', (req, res) => {
    const body = req.body ?? {};
    if (Array.isArray(body.active)) {
      const active = bugs.setOnly(body.active.filter((id: unknown): id is BugId => bugs.isValidId(id)));
      return res.json({ active });
    }
    if (bugs.isValidId(body.id)) {
      const active = body.enabled === false ? bugs.disable(body.id) : bugs.enable(body.id);
      return res.json({ active });
    }
    return res.status(400).json({ error: 'Provide { id, enabled? } or { active: BugId[] }' });
  });

  app.delete('/api/dev/bugs', (_req, res) => {
    res.json({ active: bugs.clear() });
  });

  app.get('/dashboard', (_req, res) => res.sendFile(join(publicDir, 'dashboard.html')));
  app.use('/dashboard', express.static(publicDir));
  app.get('/', (_req, res) => res.redirect('/dashboard'));

  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const e = err as { type?: string; status?: number; message?: string };
    if (e?.type === 'entity.parse.failed' || e?.status === 400) {
      res.status(400).json({ error: 'invalid_json' });
      return;
    }
    res.status(e?.status && e.status >= 400 && e.status < 600 ? e.status : 500).json({
      error: e?.message ?? 'internal_error',
    });
  });

  return { app, httpServer, io: hub.io, publish: hub.publish, sim, video, retained, faults, bugs, incidents };
}
