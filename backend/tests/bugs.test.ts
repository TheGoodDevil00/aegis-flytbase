import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { ALL_BUG_IDS, RUNTIME_FLAGS_HEADER } from '@cockpit/protocol';

let app: ReturnType<typeof createApp>;

beforeAll(async () => {
  app = createApp({
    simSharedSecret: 'secret',
    simUrl: 'http://127.0.0.1:1',
    corsOrigin: ['*'],
    orgId: 'flytbase',
    videoApiUrl: 'http://127.0.0.1:1',
    videoRtspInternal: 'rtsp://localhost:8554',
    videoWhepPublicUrl: 'http://localhost:8889',
    videoSampleFiles: ['/samples/sample-1.mp4'],
  });
  await new Promise<void>((r) => app.httpServer.listen(0, r));
});

afterAll(() => {
  app.incidents.stopWatchers();
  app.io.close();
  app.httpServer.close();
});

describe('BugRegistry & /api/dev/bugs', () => {
  it('starts clean with all 8 catalogued bugs inactive', async () => {
    const res = await request(app.app).get('/api/dev/bugs');
    expect(res.status).toBe(200);
    expect(res.body.active).toEqual([]);
    expect(res.body.catalog).toHaveLength(8);
  });

  it('toggles individual and batch bugs and verifies realistic mutant behaviors', async () => {
    for (const id of ALL_BUG_IDS) {
      const on = await request(app.app).post('/api/dev/bugs').send({ id, enabled: true });
      expect(on.status).toBe(200);
      expect(on.body.active).toContain(id);

      const off = await request(app.app).post('/api/dev/bugs').send({ id, enabled: false });
      expect(off.status).toBe(200);
      expect(off.body.active).not.toContain(id);
    }

    const batch = await request(app.app)
      .post('/api/dev/bugs')
      .send({ active: ['BUG-L1-DOUBLE-JOIN', 'BUG-L3-MARKER-FANOUT-DUP'] });
    expect(batch.status).toBe(200);
    expect(batch.body.active).toEqual(['BUG-L1-DOUBLE-JOIN', 'BUG-L3-MARKER-FANOUT-DUP']);

    // Verify header propagation on incident endpoint
    const inc = await request(app.app).post('/api/incidents').send({
      title: 'Header test',
      location: { latitude: 18.5613, longitude: 73.6944 },
    });
    expect(inc.headers[RUNTIME_FLAGS_HEADER]).toContain('BUG-L1-DOUBLE-JOIN');

    // Verify double-join mutant actually duplicates
    const joinToken = inc.body.joinToken as string;
    const j1 = await request(app.app).post(`/api/incidents/join/${joinToken}`).send({
      name: 'Double Test',
      role: 'fire',
      deviceMode: 'field',
      clientJoinKey: 'same-key',
    });
    const j2 = await request(app.app).post(`/api/incidents/join/${joinToken}`).send({
      name: 'Double Test',
      role: 'fire',
      deviceMode: 'field',
      clientJoinKey: 'same-key',
    });
    expect(j1.body.participant.id).not.toBe(j2.body.participant.id);

    // Verify realistic marker-fanout-dup mutant emits distinct annotation IDs without -dup suffix
    const a1 = await request(app.app)
      .post(`/api/incidents/${inc.body.incident.id}/annotations`)
      .set('authorization', `Bearer ${j1.body.participantToken}`)
      .send({
        kind: 'pin',
        label: 'Zone A',
        geometry: { type: 'Point', coordinates: { latitude: 18.562, longitude: 73.695 } },
      });
    expect(a1.body.duplicates).toHaveLength(1);
    expect(a1.body.duplicates[0].id).not.toBe(a1.body.annotation.id);
    expect(a1.body.duplicates[0].id).not.toContain('-dup');

    const a2 = await request(app.app)
      .post(`/api/incidents/${inc.body.incident.id}/annotations`)
      .set('authorization', `Bearer ${j1.body.participantToken}`)
      .send({
        kind: 'pin',
        label: 'Zone A',
        geometry: { type: 'Point', coordinates: { latitude: 18.5621, longitude: 73.6951 } },
        supersedesId: a1.body.annotation.id,
      });
    const state = await request(app.app)
      .get(`/api/incidents/${inc.body.incident.id}`)
      .set('authorization', `Bearer ${j1.body.participantToken}`);
    const oldStillActive = state.body.annotations.find((a: { id: string; status: string }) => a.id === a1.body.annotation.id);
    expect(oldStillActive.status).toBe('active');
    expect(a2.body.duplicates).toHaveLength(1);

    // Verify BUG-L1-OPTIMISTIC-CLOSE-LIE propagates in runtime flags header (client-side defect in incident.store.ts)
    await request(app.app).post('/api/dev/bugs').send({ active: ['BUG-L1-OPTIMISTIC-CLOSE-LIE'] });
    const lieState = await request(app.app)
      .get(`/api/incidents/${inc.body.incident.id}`)
      .set('authorization', `Bearer ${inc.body.participantToken}`);
    expect(lieState.headers[RUNTIME_FLAGS_HEADER]).toContain('BUG-L1-OPTIMISTIC-CLOSE-LIE');

    // Verify write-path BUG-L3-RECONNECT-LOST-AUDIT: drops ack audit write & misattributes/corrupts seq on message.sent
    await request(app.app).post('/api/dev/bugs').send({ active: ['BUG-L3-RECONNECT-LOST-AUDIT'] });
    const msg = await request(app.app)
      .post(`/api/incidents/${inc.body.incident.id}/messages`)
      .set('authorization', `Bearer ${inc.body.participantToken}`)
      .send({ clientMsgId: 'm1', scope: 'everyone', priority: 'urgent_order', text: 'Test order' });
    await request(app.app)
      .post(`/api/incidents/${inc.body.incident.id}/messages/${msg.body.message.id}/ack`)
      .set('authorization', `Bearer ${j1.body.participantToken}`);

    // Active incident review returns 403 for non-owner token; close incident before reading reviewToken
    expect((await request(app.app).get(`/api/incidents/${inc.body.incident.id}/review?token=${inc.body.reviewToken}`)).status).toBe(403);
    await request(app.app)
      .post(`/api/incidents/${inc.body.incident.id}/close`)
      .set('authorization', `Bearer ${inc.body.ownerToken}`);

    const badReview = await request(app.app).get(`/api/incidents/${inc.body.incident.id}/review?token=${inc.body.reviewToken}`);
    expect(badReview.status).toBe(200);
    const timeline = badReview.body.timeline as Array<{ seq: number; type: string; actor: { name: string }; summary: string }>;
    // Ack event was dropped on write
    expect(timeline.some((e) => e.type === 'message.acknowledged')).toBe(false);
    // At least one message.sent event was misattributed (not Incident Commander)
    const msgSentEvt = timeline.find((e) => e.type === 'message.sent' && e.summary.includes('Test order'));
    expect(msgSentEvt).toBeDefined();
    expect(msgSentEvt?.actor.name).not.toBe('Incident Commander');
    // Seq ordering corrupted (non-monotonic)
    let nonMonotonic = false;
    for (let i = 1; i < timeline.length; i++) {
      if (timeline[i].seq <= timeline[i - 1].seq) nonMonotonic = true;
    }
    expect(nonMonotonic).toBe(true);

    // Clear restores clean baseline
    const cleared = await request(app.app).delete('/api/dev/bugs');
    expect(cleared.status).toBe(200);
    expect(cleared.body.active).toEqual([]);
  });
});
