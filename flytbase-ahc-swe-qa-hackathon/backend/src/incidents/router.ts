import { Router, type NextFunction, type Request, type Response } from 'express';
import { RUNTIME_FLAGS_HEADER } from '@cockpit/protocol';
import type { AgencyRole, DeviceInfo, DeviceMode, DroneRequestStatus, GeoPoint } from '@cockpit/protocol';
import type { BugRegistry } from '../bugs/registry.js';
import type { SimClient } from '../control/sim-client.js';
import { IncidentError, type IncidentManager, type TokenResolution } from './store.js';

function extractBearer(req: Request, allowQuery = false): string | null {
  const auth = req.get('authorization');
  if (auth && auth.toLowerCase().startsWith('bearer ')) {
    const token = auth.slice(7).trim();
    if (token) return token;
  }
  if (allowQuery) {
    const qToken = req.query.token;
    if (typeof qToken === 'string' && qToken.trim()) return qToken.trim();
  }
  return null;
}

const VALID_ROLES = new Set<AgencyRole>(['drone_ops', 'fire', 'police', 'paramedics', 'hazmat', 'security', 'command']);
const VALID_DRONE_REQUEST_STATUS = new Set<DroneRequestStatus>(['pending', 'assigned', 'on_target', 'resolved']);

export function incidentRouter(incidents: IncidentManager, sim: SimClient, bugs: BugRegistry): Router {
  const r = Router();

  // Attach technical runtime flags header on incident API responses (never rendered in UI).
  r.use((_req, res, next) => {
    res.setHeader(RUNTIME_FLAGS_HEADER, bugs.headerValue());
    next();
  });

  const handle = (fn: (req: Request, res: Response) => Promise<void> | void) => {
    return async (req: Request, res: Response, _next: NextFunction) => {
      try {
        await fn(req, res);
      } catch (e) {
        if (e instanceof IncidentError) {
          res.status(e.status).json({ error: e.code, message: e.message });
          return;
        }
        res.status(500).json({ error: (e as Error).message });
      }
    };
  };

  const getDevicesSafe = async (): Promise<DeviceInfo[]> => {
    try {
      return await sim.devices();
    } catch {
      return [];
    }
  };

  const requireIncidentToken = (
    req: Request,
    allowedKinds: TokenResolution['kind'][],
    opts: { allowLeft?: boolean; allowQuery?: boolean } = {},
  ): TokenResolution => {
    const token = extractBearer(req, opts.allowQuery === true);
    if (!token) throw new IncidentError(401, 'token_required');
    const resolved = incidents.resolveToken(token);
    if (!resolved) throw new IncidentError(401, 'invalid_token');
    if (resolved.incidentId !== req.params.id) throw new IncidentError(403, 'wrong_incident');
    if (!allowedKinds.includes(resolved.kind)) throw new IncidentError(403, 'forbidden');
    if (!opts.allowLeft && resolved.participantId) {
      const p = incidents.getParticipant(resolved.incidentId, resolved.participantId);
      if (p && p.leftAt !== null) throw new IncidentError(403, 'participant_left');
    }
    return resolved;
  };

  r.post(
    '/',
    handle((req, res) => {
      const body = req.body ?? {};
      const result = incidents.createIncident({
        title: body.title,
        summary: body.summary,
        severity: body.severity,
        ownerName: body.ownerName,
        ownerRole: VALID_ROLES.has(body.ownerRole) ? body.ownerRole : 'drone_ops',
        location: body.location as GeoPoint,
        initialPerimeter: Array.isArray(body.initialPerimeter) ? body.initialPerimeter : undefined,
        assignedDroneIds: Array.isArray(body.assignedDroneIds) ? body.assignedDroneIds : [],
      });
      res.status(201).json(result);
    }),
  );

  r.get('/active', (_req, res) => {
    res.json({ incidents: incidents.listActiveIncidents() });
  });

  r.get(
    '/join/:joinToken',
    handle((req, res) => {
      res.json(incidents.getJoinMetadata(req.params.joinToken));
    }),
  );

  r.post(
    '/join/:joinToken',
    handle((req, res) => {
      const body = req.body ?? {};
      const role: AgencyRole = VALID_ROLES.has(body.role) ? body.role : 'fire';
      const deviceMode: DeviceMode = body.deviceMode === 'command' ? 'command' : 'field';
      const result = incidents.joinIncident(req.params.joinToken, {
        name: body.name,
        role,
        deviceMode,
        clientJoinKey: typeof body.clientJoinKey === 'string' ? body.clientJoinKey : undefined,
        location: body.location,
      });
      res.status(200).json(result);
    }),
  );

  r.get(
    '/:id/review',
    handle((req, res) => {
      const resolved = requireIncidentToken(req, ['review', 'participant', 'owner'], { allowLeft: true, allowQuery: true });
      const rec = incidents.getIncidentRecord(req.params.id);
      if (!rec) throw new IncidentError(404, 'incident_not_found');
      if (rec.status !== 'closed' && resolved.kind !== 'owner') {
        throw new IncidentError(403, 'incident_not_closed');
      }
      res.json(incidents.getReviewBundle(req.params.id));
    }),
  );

  r.get(
    '/:id/sitrep',
    handle(async (req, res) => {
      requireIncidentToken(req, ['participant', 'owner']);
      const devices = await getDevicesSafe();
      res.json(incidents.buildSitRep(req.params.id, devices));
    }),
  );

  r.get(
    '/:id',
    handle(async (req, res) => {
      const resolved = requireIncidentToken(req, ['participant', 'owner']);
      const devices = await getDevicesSafe();
      res.json(incidents.getStateBundle(req.params.id, resolved, devices));
    }),
  );

  r.post(
    '/:id/location',
    handle((req, res) => {
      const resolved = requireIncidentToken(req, ['participant', 'owner']);
      const participant = incidents.updateLocation(req.params.id, resolved.participantId!, req.body as GeoPoint);
      res.json({ participant });
    }),
  );

  r.post(
    '/:id/leave',
    handle((req, res) => {
      const resolved = requireIncidentToken(req, ['participant', 'owner']);
      incidents.leaveIncident(req.params.id, resolved.participantId!);
      res.json({ ok: true });
    }),
  );

  r.post(
    '/:id/annotations',
    handle((req, res) => {
      const resolved = requireIncidentToken(req, ['participant', 'owner']);
      const out = incidents.createAnnotation(req.params.id, resolved.participantId!, req.body ?? {});
      res.status(201).json(out);
    }),
  );

  r.patch(
    '/:id/annotations/:annId/resolve',
    handle((req, res) => {
      const resolved = requireIncidentToken(req, ['participant', 'owner']);
      const annotation = incidents.resolveAnnotation(req.params.id, resolved.participantId!, req.params.annId);
      res.json({ annotation });
    }),
  );

  r.post(
    '/:id/messages',
    handle((req, res) => {
      const resolved = requireIncidentToken(req, ['participant', 'owner']);
      const out = incidents.sendMessage(req.params.id, resolved.participantId!, req.body ?? {});
      res.status(out.deduplicated ? 200 : 201).json({ message: out.message });
    }),
  );

  r.post(
    '/:id/messages/:msgId/ack',
    handle((req, res) => {
      const resolved = requireIncidentToken(req, ['participant', 'owner']);
      const message = incidents.ackMessage(req.params.id, resolved.participantId!, req.params.msgId);
      res.json({ message });
    }),
  );

  r.post(
    '/:id/observations',
    handle((req, res) => {
      const resolved = requireIncidentToken(req, ['participant', 'owner']);
      const out = incidents.createObservation(req.params.id, resolved.participantId!, req.body ?? {});
      res.status(201).json(out);
    }),
  );

  r.post(
    '/:id/drone-requests',
    handle((req, res) => {
      const resolved = requireIncidentToken(req, ['participant', 'owner']);
      const droneRequest = incidents.createDroneRequest(req.params.id, resolved.participantId!, req.body ?? {});
      res.status(201).json({ droneRequest });
    }),
  );

  r.patch(
    '/:id/drone-requests/:reqId',
    handle((req, res) => {
      const resolved = requireIncidentToken(req, ['participant', 'owner']);
      const status = req.body?.status as DroneRequestStatus;
      if (!VALID_DRONE_REQUEST_STATUS.has(status)) throw new IncidentError(400, 'invalid_status');
      const droneRequest = incidents.updateDroneRequest(req.params.id, resolved.participantId!, req.params.reqId, {
        status,
        assignedDroneId: typeof req.body?.assignedDroneId === 'string' ? req.body.assignedDroneId : undefined,
      });
      res.json({ droneRequest });
    }),
  );

  r.post(
    '/:id/handover',
    handle((req, res) => {
      const resolved = requireIncidentToken(req, ['owner', 'participant']);
      const targetParticipantId = req.body?.targetParticipantId;
      if (typeof targetParticipantId !== 'string' || !targetParticipantId) {
        throw new IncidentError(400, 'target_participant_required');
      }
      const out = incidents.handover(req.params.id, resolved, targetParticipantId);
      res.json({ incident: out.incident, newOwnerId: out.newOwnerId });
    }),
  );

  r.post(
    '/:id/close',
    handle((req, res) => {
      const resolved = requireIncidentToken(req, ['owner', 'participant']);
      const out = incidents.closeIncident(req.params.id, resolved);
      res.json(out);
    }),
  );

  return r;
}
