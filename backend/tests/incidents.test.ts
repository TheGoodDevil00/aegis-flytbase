import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { io as ioc, type Socket } from 'socket.io-client';
import { createApp } from '../src/app.js';
import { CLIENT_EVENTS, INCIDENT_SOCKET_EVENTS, topic } from '@cockpit/protocol';

const SIM_SECRET = 'sim-secret';
let app: ReturnType<typeof createApp>;
let baseUrl = '';

beforeAll(async () => {
  app = createApp({
    simSharedSecret: SIM_SECRET,
    simUrl: 'http://127.0.0.1:1',
    corsOrigin: ['*'],
    orgId: 'flytbase',
    videoApiUrl: 'http://127.0.0.1:1',
    videoRtspInternal: 'rtsp://localhost:8554',
    videoWhepPublicUrl: 'http://localhost:8889',
    videoSampleFiles: ['/samples/sample-1.mp4'],
    stationaryThresholdMs: 5000,
  });
  await new Promise<void>((r) => app.httpServer.listen(0, r));
  const addr = app.httpServer.address();
  baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
});

afterAll(() => {
  app.incidents.stopWatchers();
  app.io.close();
  app.httpServer.close();
});

function connect(auth: Record<string, unknown>, ns = '/'): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const s = ioc(`${baseUrl}${ns}`, { auth, transports: ['websocket'], reconnection: false });
    s.on('connect', () => resolve(s));
    s.on('connect_error', (e) => reject(e));
  });
}

describe('incident lifecycle, security, real-time sync, and immutable review', () => {
  it('supports multi-agency emergency workflow end-to-end', async () => {
    const sim = await connect({ secret: SIM_SECRET }, '/sim');
    sim.emit('publish', {
      topic: 'devices',
      payload: [
        { id: 'drone-1', type: 'drone', name: 'Drone 1', dockId: 'dock-1' },
        { id: 'drone-2', type: 'drone', name: 'Drone 2', dockId: 'dock-2' },
        { id: 'dock-1', type: 'dock', name: 'Dock 1', droneId: 'drone-1' },
        { id: 'dock-2', type: 'dock', name: 'Dock 2', droneId: 'drone-2' },
      ],
    });
    sim.emit('publish', {
      topic: topic('flytbase', 'drone-1', 'global_position'),
      payload: {
        position: { latitude: 18.5613, longitude: 73.6944, height: 25, elevation: 575, gps_satellites: 18 },
        speed: { horizontal: 0, vertical: 0 },
        home_position: { latitude: 18.5613, longitude: 73.6944, distance: 0 },
        timestamp: Date.now(),
      },
    });
    sim.emit('publish', {
      topic: topic('flytbase', 'drone-2', 'global_position'),
      payload: {
        position: { latitude: 18.5625, longitude: 73.6955, height: 30, elevation: 580, gps_satellites: 18 },
        speed: { horizontal: 0, vertical: 0 },
        home_position: { latitude: 18.5625, longitude: 73.6955, distance: 0 },
        timestamp: Date.now(),
      },
    });
    await new Promise((r) => setTimeout(r, 40));

    // 1. Create incident A (only drone-1 assigned)
    const createRes = await request(app.app).post('/api/incidents').send({
      title: 'Warehouse 4 Chemical Fire',
      severity: 'critical',
      ownerName: 'Cmdr. Mehta',
      location: { latitude: 18.5613, longitude: 73.6944 },
      assignedDroneIds: ['drone-1', 'drone-2'],
    });
    expect(createRes.status).toBe(201);
    const { incident, joinToken, participantToken: ownerParticipantToken, ownerToken, reviewToken } = createRes.body;
    expect(incident.id).toMatch(/^inc-/);

    // Create incident B for cross-incident isolation check
    const incB = await request(app.app).post('/api/incidents').send({
      title: 'Other Incident',
      location: { latitude: 18.57, longitude: 73.70 },
      assignedDroneIds: ['drone-2'],
    });
    expect(incB.status).toBe(201);
    const incBToken = incB.body.participantToken as string;

    // 2. Join metadata & idempotent double-join
    const meta = await request(app.app).get(`/api/incidents/join/${joinToken}`);
    expect(meta.status).toBe(200);
    expect(meta.body.title).toBe('Warehouse 4 Chemical Fire');

    const [j1, j2] = await Promise.all([
      request(app.app).post(`/api/incidents/join/${joinToken}`).send({
        name: 'Capt. Rao',
        role: 'fire',
        deviceMode: 'field',
        clientJoinKey: 'rao-key-1',
        location: { latitude: 18.5614, longitude: 73.6945 },
      }),
      request(app.app).post(`/api/incidents/join/${joinToken}`).send({
        name: 'Capt. Rao',
        role: 'fire',
        deviceMode: 'field',
        clientJoinKey: 'rao-key-1',
        location: { latitude: 18.5614, longitude: 73.6945 },
      }),
    ]);
    expect(j1.status).toBe(200);
    expect(j2.status).toBe(200);
    expect(j1.body.participant.id).toBe(j2.body.participant.id);
    const fireToken = j1.body.participantToken as string;

    const medicJoin = await request(app.app).post(`/api/incidents/join/${joinToken}`).send({
      name: 'Lead Nair',
      role: 'paramedics',
      deviceMode: 'field',
    });
    const medicToken = medicJoin.body.participantToken as string;

    // 3. Outsider & cross-incident isolation
    expect((await request(app.app).get(`/api/incidents/${incident.id}`)).status).toBe(401);
    expect((await request(app.app).get(`/api/incidents/${incident.id}`).set('authorization', `Bearer ${incBToken}`)).status).toBe(403);

    // 4. Socket room + unassigned device rejection
    const incBSock = await connect({ incidentToken: incBToken });
    const receivedUnauthorized: unknown[] = [];
    incBSock.on(CLIENT_EVENTS.DEVICE_TELEMETRY, (env: { deviceId: string }) => receivedUnauthorized.push(env.deviceId));
    incBSock.emit(CLIENT_EVENTS.SUBSCRIBE_DEVICE, { orgId: 'flytbase', deviceId: 'drone-1' });
    await new Promise((r) => setTimeout(r, 60));
    expect(receivedUnauthorized).not.toContain('drone-1');

    // Authorized wildcard telemetry subscription
    const fireSock = await connect({ incidentToken: fireToken });
    const wildcardGot = new Promise<unknown>((r) => fireSock.once(CLIENT_EVENTS.DEVICE_TELEMETRY, r));
    fireSock.emit(CLIENT_EVENTS.SUBSCRIBE_DEVICE, { orgId: 'flytbase', deviceId: 'drone-1' });
    expect(await wildcardGot).toMatchObject({ deviceId: 'drone-1', orgId: 'flytbase' });

    // 5. Spatial annotations + boundary superseding (v1 -> v2)
    const v1Res = await request(app.app)
      .post(`/api/incidents/${incident.id}/annotations`)
      .set('authorization', `Bearer ${fireToken}`)
      .send({
        kind: 'hazard_zone',
        label: 'North No-Go',
        geometry: {
          type: 'Polygon',
          coordinates: [
            { latitude: 18.562, longitude: 73.694 },
            { latitude: 18.563, longitude: 73.694 },
            { latitude: 18.563, longitude: 73.695 },
          ],
        },
        clientAnnId: 'ann-v1',
      });
    expect(v1Res.status).toBe(201);
    const v1Id = v1Res.body.annotation.id;

    const v2Res = await request(app.app)
      .post(`/api/incidents/${incident.id}/annotations`)
      .set('authorization', `Bearer ${fireToken}`)
      .send({
        kind: 'hazard_zone',
        label: 'North No-Go',
        geometry: {
          type: 'Polygon',
          coordinates: [
            { latitude: 18.562, longitude: 73.694 },
            { latitude: 18.564, longitude: 73.694 },
            { latitude: 18.564, longitude: 73.696 },
          ],
        },
        supersedesId: v1Id,
      });
    expect(v2Res.status).toBe(201);
    expect(v2Res.body.annotation.version).toBe(2);
    expect(v2Res.body.supersededId).toBe(v1Id);

    // 6. Urgent order + idempotent send + ack + team/direct visibility
    const msgRes = await request(app.app)
      .post(`/api/incidents/${incident.id}/messages`)
      .set('authorization', `Bearer ${ownerParticipantToken}`)
      .send({
        clientMsgId: 'urgent-1',
        scope: 'everyone',
        priority: 'urgent_order',
        text: 'All crews pull back north of access road',
      });
    expect(msgRes.status).toBe(201);
    const msgDup = await request(app.app)
      .post(`/api/incidents/${incident.id}/messages`)
      .set('authorization', `Bearer ${ownerParticipantToken}`)
      .send({
        clientMsgId: 'urgent-1',
        scope: 'everyone',
        priority: 'urgent_order',
        text: 'All crews pull back north of access road',
      });
    expect(msgDup.status).toBe(200);
    expect(msgDup.body.message.id).toBe(msgRes.body.message.id);

    // Team-scoped message invisible to paramedics
    await request(app.app)
      .post(`/api/incidents/${incident.id}/messages`)
      .set('authorization', `Bearer ${fireToken}`)
      .send({ clientMsgId: 'team-fire-1', scope: 'team', targetRole: 'fire', text: 'Hydrant pressure low' });

    const medicState = await request(app.app)
      .get(`/api/incidents/${incident.id}`)
      .set('authorization', `Bearer ${medicToken}`);
    expect(medicState.body.messages.some((m: { text: string }) => m.text === 'Hydrant pressure low')).toBe(false);

    // Ack urgent order
    const ackRes = await request(app.app)
      .post(`/api/incidents/${incident.id}/messages/${msgRes.body.message.id}/ack`)
      .set('authorization', `Bearer ${fireToken}`);
    expect(ackRes.status).toBe(200);
    expect(ackRes.body.message.ackedBy).toContain(j1.body.participant.id);

    // 7. Reconnect SYNC_SINCE marks deliveredTo
    const medicSock = await connect({ incidentToken: medicToken });
    const syncAck = await new Promise<{ latestSeq: number; messages: Array<{ id: string; deliveredTo: string[] }> }>((r) =>
      medicSock.emit(INCIDENT_SOCKET_EVENTS.SYNC_SINCE, { lastSeq: 0 }, r),
    );
    const urgentSynced = syncAck.messages.find((m) => m.id === msgRes.body.message.id);
    expect(urgentSynced?.deliveredTo).toContain(medicJoin.body.participant.id);

    // 8. Observation + Drone request nearest-drone recommender
    const obsRes = await request(app.app)
      .post(`/api/incidents/${incident.id}/observations`)
      .set('authorization', `Bearer ${fireToken}`)
      .send({
        clientObsId: 'obs-1',
        caption: 'Venting cylinder Bldg C',
        category: 'hazard',
        coordinates: { latitude: 18.5625, longitude: 73.6955 },
      });
    expect(obsRes.status).toBe(201);
    expect(obsRes.body.annotation).toBeDefined();

    const dreqRes = await request(app.app)
      .post(`/api/incidents/${incident.id}/drone-requests`)
      .set('authorization', `Bearer ${fireToken}`)
      .send({
        mode: 'inspect_point',
        coordinates: { latitude: 18.5625, longitude: 73.6955 },
        note: 'Check roof heat',
      });
    expect(dreqRes.status).toBe(201);
    expect(dreqRes.body.droneRequest.recommendedDroneId).toBe('drone-2');

    // 9. SitRep digest
    const sitrep = await request(app.app)
      .get(`/api/incidents/${incident.id}/sitrep`)
      .set('authorization', `Bearer ${medicToken}`);
    expect(sitrep.status).toBe(200);
    expect(sitrep.body.activeUrgentOrders).toHaveLength(1);
    expect(sitrep.body.activeHazardsAndZones.some((a: { id: string }) => a.id === v1Id)).toBe(false);

    // 10. Shift handover
    const nonOwnerClose = await request(app.app)
      .post(`/api/incidents/${incident.id}/close`)
      .set('authorization', `Bearer ${medicToken}`);
    expect(nonOwnerClose.status).toBe(403);

    const handover = await request(app.app)
      .post(`/api/incidents/${incident.id}/handover`)
      .set('authorization', `Bearer ${ownerToken}`)
      .send({ targetParticipantId: j1.body.participant.id });
    expect(handover.status).toBe(200);
    expect(handover.body.newOwnerId).toBe(j1.body.participant.id);

    // Old owner token rotated out
    const oldOwnerClose = await request(app.app)
      .post(`/api/incidents/${incident.id}/close`)
      .set('authorization', `Bearer ${ownerToken}`);
    expect(oldOwnerClose.status).toBe(401);

    // 11. Close incident as new owner -> 410 on join/writes, immutable review readable
    const closeRes = await request(app.app)
      .post(`/api/incidents/${incident.id}/close`)
      .set('authorization', `Bearer ${fireToken}`);
    expect(closeRes.status).toBe(200);
    expect(closeRes.body.incident.status).toBe('closed');

    expect((await request(app.app).get(`/api/incidents/join/${joinToken}`)).status).toBe(410);
    expect(
      (
        await request(app.app)
          .post(`/api/incidents/${incident.id}/messages`)
          .set('authorization', `Bearer ${fireToken}`)
          .send({ clientMsgId: 'after-close', scope: 'everyone', text: 'Should fail' })
      ).status,
    ).toBe(410);

    const review = await request(app.app).get(`/api/incidents/${incident.id}/review?token=${reviewToken}`);
    expect(review.status).toBe(200);
    expect(review.body.incident.status).toBe('closed');
    const types = review.body.timeline.map((e: { type: string }) => e.type);
    expect(types).toContain('incident.started');
    expect(types).toContain('message.acknowledged');
    expect(types).toContain('incident.ownership_transferred');
    expect(types).toContain('incident.closed');

    // Archive is deep-frozen in memory
    const frozen = app.incidents.getReviewBundle(incident.id);
    expect(Object.isFrozen(frozen)).toBe(true);
    expect(Object.isFrozen(frozen.timeline)).toBe(true);

    sim.close();
    incBSock.close();
    fireSock.close();
    medicSock.close();
  });

  it('enforces hardened security checks on invalid socket tokens, external commands, left tokens, and observation coordinates', async () => {
    // 1. Invalid incidentToken socket gets disconnected immediately
    const badSock = ioc(baseUrl, { auth: { incidentToken: 'bogus-token' }, transports: ['websocket'], reconnection: false });
    const disconnected = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 1500);
      badSock.on('disconnect', () => {
        clearTimeout(timer);
        resolve(true);
      });
    });
    expect(disconnected).toBe(true);
    badSock.close();

    // 2. Non-pilot responder cannot issue drone commands via Socket.IO
    const inc = await request(app.app).post('/api/incidents').send({
      title: 'Security Check',
      location: { latitude: 18.56, longitude: 73.69 },
      assignedDroneIds: ['drone-1'],
    });
    const join = await request(app.app).post(`/api/incidents/join/${inc.body.joinToken}`).send({
      name: 'Field Sec',
      role: 'fire',
      deviceMode: 'field',
    });
    const fireTok = join.body.participantToken as string;
    const sock = await connect({ incidentToken: fireTok });
    const cmdAck = await new Promise<{ ok: boolean; error?: string }>((r) =>
      sock.emit(CLIENT_EVENTS.COMMAND, { deviceId: 'drone-1', type: 'takeoff' }, r),
    );
    expect(cmdAck.ok).toBe(false);
    expect(cmdAck.error).toBe('forbidden');
    sock.close();

    // 3. Observation without valid coordinates returns 400
    const badObs = await request(app.app)
      .post(`/api/incidents/${inc.body.incident.id}/observations`)
      .set('authorization', `Bearer ${fireTok}`)
      .send({ clientObsId: 'obs-bad', caption: 'Missing coords', category: 'hazard' });
    expect(badObs.status).toBe(400);

    // 4. Participant who left cannot mutate incident state, but can still view review
    const leaveRes = await request(app.app)
      .post(`/api/incidents/${inc.body.incident.id}/leave`)
      .set('authorization', `Bearer ${fireTok}`);
    expect(leaveRes.status).toBe(200);

    const postLeaveWrite = await request(app.app)
      .post(`/api/incidents/${inc.body.incident.id}/messages`)
      .set('authorization', `Bearer ${fireTok}`)
      .send({ clientMsgId: 'after-leave', scope: 'everyone', text: 'Should fail' });
    expect(postLeaveWrite.status).toBe(403);

    const postLeaveReviewActive = await request(app.app)
      .get(`/api/incidents/${inc.body.incident.id}/review`)
      .set('authorization', `Bearer ${fireTok}`);
    expect(postLeaveReviewActive.status).toBe(403);

    // Owner cannot leave active incident directly (must handover or close)
    const ownerLeave = await request(app.app)
      .post(`/api/incidents/${inc.body.incident.id}/leave`)
      .set('authorization', `Bearer ${inc.body.participantToken}`);
    expect(ownerLeave.status).toBe(409);
    expect(ownerLeave.body.error).toBe('owner_must_handover_or_close');

    // Close incident -> left participant can now read immutable review
    await request(app.app)
      .post(`/api/incidents/${inc.body.incident.id}/close`)
      .set('authorization', `Bearer ${inc.body.ownerToken}`);
    const postLeaveReviewClosed = await request(app.app)
      .get(`/api/incidents/${inc.body.incident.id}/review`)
      .set('authorization', `Bearer ${fireTok}`);
    expect(postLeaveReviewClosed.status).toBe(200);
  });

  it('blocks privilege escalation after incident:leave, blocks devices topic, and handles null socket payloads', async () => {
    const sim = await connect({ secret: SIM_SECRET }, '/sim');
    sim.emit('publish', {
      topic: 'devices',
      payload: [
        { id: 'drone-1', type: 'drone', name: 'Drone 1', dockId: 'dock-1' },
        { id: 'drone-2', type: 'drone', name: 'Drone 2', dockId: 'dock-2' },
      ],
    });
    await new Promise((r) => setTimeout(r, 30));

    const inc = await request(app.app).post('/api/incidents').send({
      title: 'Escalation Test',
      location: { latitude: 18.56, longitude: 73.69 },
      assignedDroneIds: ['drone-1'],
    });
    const join = await request(app.app).post(`/api/incidents/join/${inc.body.joinToken}`).send({
      name: 'External Unit',
      role: 'fire',
      deviceMode: 'field',
    });
    expect(join.body.reviewToken).toBeNull();
    const fireTok = join.body.participantToken as string;

    const sock = await connect({ incidentToken: fireTok });

    // Null payload must not crash server
    sock.emit(CLIENT_EVENTS.SUBSCRIBE, null);
    sock.emit(CLIENT_EVENTS.SUBSCRIBE_DEVICE, null);

    // Non-telemetry 'devices' topic blocked for incident-scoped socket
    const leaked: unknown[] = [];
    sock.on('devices', (p: unknown) => leaked.push(p));
    sock.on(CLIENT_EVENTS.DEVICE_TELEMETRY, (p: unknown) => leaked.push(p));
    sock.emit(CLIENT_EVENTS.SUBSCRIBE, { topic: 'devices' });
    await new Promise((r) => setTimeout(r, 30));
    sim.emit('publish', { topic: 'devices', payload: [{ id: 'drone-2', type: 'drone', name: 'Drone 2', dockId: 'dock-2' }] });
    await new Promise((r) => setTimeout(r, 50));
    expect(leaked).toHaveLength(0);

    // Leave incident room over socket, then try escalating to unassigned drone-2 + command
    sock.emit(INCIDENT_SOCKET_EVENTS.LEAVE_ROOM);
    await new Promise((r) => setTimeout(r, 40));

    sock.emit(CLIENT_EVENTS.SUBSCRIBE_DEVICE, { orgId: 'flytbase', deviceId: 'drone-2' });
    await new Promise((r) => setTimeout(r, 30));
    sim.emit('publish', {
      topic: topic('flytbase', 'drone-2', 'flight_status'),
      payload: { flight_status: 'in_flight', timestamp: Date.now() },
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(leaked).toHaveLength(0);

    const escCmdAck = await new Promise<{ ok: boolean; error?: string }>((r) =>
      sock.emit(CLIENT_EVENTS.COMMAND, { deviceId: 'drone-2', type: 'takeoff' }, r),
    );
    expect(escCmdAck.ok).toBe(false);

    sock.close();
    sim.close();
  });

  it('enforces 3-way confidentiality, disconnect on /leave, idempotency isolation, same-name join safety, and input validation', async () => {
    const inc = await request(app.app).post('/api/incidents').send({
      title: 'Confidentiality Check',
      location: { latitude: 18.56, longitude: 73.69 },
      assignedDroneIds: ['drone-1'],
    });
    const incId = inc.body.incident.id as string;
    const joinTok = inc.body.joinToken as string;

    // Two distinct users with identical name+role and different clientJoinKeys
    const [u1, u2] = await Promise.all([
      request(app.app).post(`/api/incidents/join/${joinTok}`).send({ name: 'Unit 1', role: 'fire', deviceMode: 'field', clientJoinKey: 'k-alpha' }),
      request(app.app).post(`/api/incidents/join/${joinTok}`).send({ name: 'Unit 1', role: 'fire', deviceMode: 'field', clientJoinKey: 'k-beta' }),
    ]);
    expect(u1.body.participant.id).not.toBe(u2.body.participant.id);
    expect(u1.body.participantToken).not.toBe(u2.body.participantToken);

    const medicJoin = await request(app.app).post(`/api/incidents/join/${joinTok}`).send({ name: 'Medic One', role: 'paramedics', deviceMode: 'field' });
    const fireTok = u1.body.participantToken as string;
    const fire2Tok = u2.body.participantToken as string;
    const medicTok = medicJoin.body.participantToken as string;

    const medicSock = await connect({ incidentToken: medicTok });
    const medicEvents: Array<{ type: string; summary?: string; payload?: Record<string, unknown> }> = [];
    medicSock.on(INCIDENT_SOCKET_EVENTS.AUDIT_EVENT, (evt: { type: string; summary?: string; payload?: Record<string, unknown> }) => medicEvents.push(evt));

    // Fire sends team + direct messages using SAME clientMsgId across two responders
    const mA = await request(app.app)
      .post(`/api/incidents/${incId}/messages`)
      .set('authorization', `Bearer ${fireTok}`)
      .send({ clientMsgId: 'same-id', scope: 'team', targetRole: 'fire', text: 'Secret fire team plan' });
    const mB = await request(app.app)
      .post(`/api/incidents/${incId}/messages`)
      .set('authorization', `Bearer ${fire2Tok}`)
      .send({ clientMsgId: 'same-id', scope: 'direct', targetParticipantId: u1.body.participant.id, text: 'Secret direct note' });
    expect(mA.status).toBe(201);
    expect(mB.status).toBe(201);
    expect(mA.body.message.id).not.toBe(mB.body.message.id);
    await new Promise((r) => setTimeout(r, 60));

    // (a) Medic REST state hides messages AND recentEvents plaintext
    const medicState = await request(app.app).get(`/api/incidents/${incId}`).set('authorization', `Bearer ${medicTok}`);
    expect(medicState.status).toBe(200);
    expect(JSON.stringify(medicState.body.messages)).not.toContain('Secret fire team plan');
    expect(JSON.stringify(medicState.body.messages)).not.toContain('Secret direct note');
    expect(JSON.stringify(medicState.body.recentEvents)).not.toContain('Secret fire team plan');
    expect(JSON.stringify(medicState.body.recentEvents)).not.toContain('Secret direct note');

    // (b) Medic socket events did not receive plaintext
    expect(JSON.stringify(medicEvents)).not.toContain('Secret fire team plan');
    expect(JSON.stringify(medicEvents)).not.toContain('Secret direct note');

    // (c) Medic cannot read active incident review
    expect((await request(app.app).get(`/api/incidents/${incId}/review`).set('authorization', `Bearer ${medicTok}`)).status).toBe(403);

    // Input validation checks
    const badSvg = await request(app.app)
      .post(`/api/incidents/${incId}/observations`)
      .set('authorization', `Bearer ${fireTok}`)
      .send({
        clientObsId: 'obs-svg',
        caption: 'Bad svg',
        category: 'hazard',
        coordinates: { latitude: 18.56, longitude: 73.69 },
        mediaDataUrl: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
      });
    expect(badSvg.status).toBe(400);

    const badLat = await request(app.app)
      .post(`/api/incidents/${incId}/annotations`)
      .set('authorization', `Bearer ${fireTok}`)
      .send({
        kind: 'pin',
        label: 'Out of bounds',
        geometry: { type: 'Point', coordinates: { latitude: 999, longitude: 73.69 } },
      });
    expect(badLat.status).toBe(400);

    const badUrgent = await request(app.app)
      .post(`/api/incidents/${incId}/messages`)
      .set('authorization', `Bearer ${medicTok}`)
      .send({ clientMsgId: 'u-bad', scope: 'everyone', priority: 'urgent_order', text: 'Unauthorized urgent' });
    expect(badUrgent.status).toBe(403);

    const queryTokNonReview = await request(app.app).get(`/api/incidents/${incId}?token=${medicTok}`);
    expect(queryTokNonReview.status).toBe(401);

    // /leave disconnects live socket and blocks sync_since
    const fireSock = await connect({ incidentToken: fireTok });
    const leaveDisconnected = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 1500);
      fireSock.on('disconnect', () => {
        clearTimeout(timer);
        resolve(true);
      });
    });
    const leaveRes = await request(app.app).post(`/api/incidents/${incId}/leave`).set('authorization', `Bearer ${fireTok}`);
    expect(leaveRes.status).toBe(200);
    expect(await leaveDisconnected).toBe(true);
    fireSock.close();

    // Verify sync_since denied after /leave
    const rejoined = await new Promise<boolean>((resolve) => {
      const s = ioc(baseUrl, { auth: { incidentToken: fireTok }, transports: ['websocket'], reconnection: false });
      const timer = setTimeout(() => {
        s.close();
        resolve(false);
      }, 1000);
      s.on('disconnect', () => {
        clearTimeout(timer);
        s.close();
        resolve(true);
      });
    });
    expect(rejoined).toBe(true);

    medicSock.close();
  });

  it('preserves backend audit timeline under socket-drop 100% and receivedAt under socket-delay', async () => {
    const sim = await connect({ secret: SIM_SECRET }, '/sim');
    const inc = await request(app.app).post('/api/incidents').send({
      title: 'Fault Audit Integrity',
      location: { latitude: 18.56, longitude: 73.69 },
      assignedDroneIds: ['drone-1'],
    });
    const incId = inc.body.incident.id as string;
    const ownerTok = inc.body.participantToken as string;

    const viewer = await connect({ incidentToken: ownerTok });
    viewer.emit(CLIENT_EVENTS.SUBSCRIBE_DEVICE, { orgId: 'flytbase', deviceId: 'drone-1' });
    await new Promise((r) => setTimeout(r, 40));

    // Seed initial drone state
    sim.emit('publish', {
      topic: topic('flytbase', 'drone-1', 'flight_status'),
      payload: { flight_status: 'standby', timestamp: Date.now() },
    });
    await new Promise((r) => setTimeout(r, 40));

    // Apply socket-drop: 100% (value is percentage 0..100)
    await app.faults.apply({ kind: 'socket-drop', value: 100 });
    sim.emit('publish', {
      topic: topic('flytbase', 'drone-1', 'flight_status'),
      payload: { flight_status: 'in_flight', timestamp: Date.now() },
    });
    await new Promise((r) => setTimeout(r, 60));
    await app.faults.clear();

    const stateAfterDrop = await request(app.app).get(`/api/incidents/${incId}`).set('authorization', `Bearer ${ownerTok}`);
    expect(stateAfterDrop.body.recentEvents.some((e: { type: string }) => e.type === 'drone.state_changed')).toBe(true);

    // Apply socket-delay and verify serverTimestamp captured BEFORE the delay
    await app.faults.apply({ kind: 'socket-delay', value: 150 });
    const beforeSend = Date.now();
    const delayedEnv = new Promise<{ serverTimestamp?: number }>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('delayed packet timeout')), 1500);
      viewer.once(CLIENT_EVENTS.DEVICE_TELEMETRY, (env: { serverTimestamp?: number }) => {
        clearTimeout(t);
        resolve(env);
      });
    });
    sim.emit('publish', {
      topic: topic('flytbase', 'drone-1', 'flight_status'),
      payload: { flight_status: 'landing', timestamp: beforeSend },
    });
    const env = await delayedEnv;
    const afterReceive = Date.now();
    expect(afterReceive - beforeSend).toBeGreaterThanOrEqual(130);
    expect(typeof env.serverTimestamp).toBe('number');
    expect(env.serverTimestamp!).toBeLessThan(afterReceive - 100);
    await app.faults.clear();

    // Verify ackMessage enforces visibility (IDOR protection on team/direct messages)
    const fireJoin = await request(app.app)
      .post(`/api/incidents/join/${inc.body.joinToken}`)
      .send({ name: 'Capt. Rao', role: 'fire', deviceMode: 'field' });
    const medicJoin = await request(app.app)
      .post(`/api/incidents/join/${inc.body.joinToken}`)
      .send({ name: 'Medic Patel', role: 'paramedics', deviceMode: 'field' });
    const teamMsgRes = await request(app.app)
      .post(`/api/incidents/${incId}/messages`)
      .set('authorization', `Bearer ${fireJoin.body.participantToken}`)
      .send({ scope: 'team', targetRole: 'fire', text: 'Fire channel private note' });
    expect(teamMsgRes.status).toBe(201);
    const idorAck = await request(app.app)
      .post(`/api/incidents/${incId}/messages/${teamMsgRes.body.message.id}/ack`)
      .set('authorization', `Bearer ${medicJoin.body.participantToken}`)
      .send({});
    expect(idorAck.status).toBe(403);

    viewer.close();
    sim.close();
  });
});
