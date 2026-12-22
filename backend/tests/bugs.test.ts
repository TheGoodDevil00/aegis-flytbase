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
  it('starts clean with all 11 catalogued bugs inactive', async () => {
    const res = await request(app.app).get('/api/dev/bugs');
    expect(res.status).toBe(200);
    expect(res.body.active).toEqual([]);
    expect(res.body.catalog).toHaveLength(11);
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

    // Verify BUG-L1-OPTIMISTIC-ACK-LIE propagates in runtime flags header (client-side defect in incident.store.ts)
    await request(app.app).post('/api/dev/bugs').send({ active: ['BUG-L1-OPTIMISTIC-ACK-LIE'] });
    const lieState = await request(app.app)
      .get(`/api/incidents/${inc.body.incident.id}`)
      .set('authorization', `Bearer ${inc.body.participantToken}`);
    expect(lieState.headers[RUNTIME_FLAGS_HEADER]).toContain('BUG-L1-OPTIMISTIC-ACK-LIE');

    // Verify BUG-L3-LATE-JOIN-STALE-ZONE leaks superseded no_go_line as active to late joiners
    await request(app.app).post('/api/dev/bugs').send({ active: ['BUG-L3-LATE-JOIN-STALE-ZONE'] });
    const z1 = await request(app.app)
      .post(`/api/incidents/${inc.body.incident.id}/annotations`)
      .set('authorization', `Bearer ${inc.body.participantToken}`)
      .send({
        kind: 'no_go_line',
        label: 'Old Perimeter',
        geometry: {
          type: 'LineString',
          coordinates: [
            { latitude: 18.562, longitude: 73.694 },
            { latitude: 18.5625, longitude: 73.695 },
          ],
        },
      });
    await request(app.app)
      .post(`/api/incidents/${inc.body.incident.id}/annotations`)
      .set('authorization', `Bearer ${inc.body.participantToken}`)
      .send({
        kind: 'no_go_line',
        label: 'Expanded Perimeter',
        supersedesId: z1.body.annotation.id,
        geometry: {
          type: 'LineString',
          coordinates: [
            { latitude: 18.563, longitude: 73.694 },
            { latitude: 18.5635, longitude: 73.6955 },
          ],
        },
      });
    const lateJoin = await request(app.app).post(`/api/incidents/join/${joinToken}`).send({
      name: 'Late Hazmat',
      role: 'hazmat',
      deviceMode: 'field',
    });
    const lateState = await request(app.app)
      .get(`/api/incidents/${inc.body.incident.id}`)
      .set('authorization', `Bearer ${lateJoin.body.participantToken}`);
    const oldZoneForLate = lateState.body.annotations.find((a: { id: string; status: string }) => a.id === z1.body.annotation.id);
    expect(oldZoneForLate?.status).toBe('active');

    // Active incident review returns 403 for non-owner token; close incident before reading reviewToken
    expect((await request(app.app).get(`/api/incidents/${inc.body.incident.id}/review?token=${inc.body.reviewToken}`)).status).toBe(403);
    await request(app.app)
      .post(`/api/incidents/${inc.body.incident.id}/close`)
      .set('authorization', `Bearer ${inc.body.ownerToken}`);

    const review = await request(app.app).get(`/api/incidents/${inc.body.incident.id}/review?token=${inc.body.reviewToken}`);
    expect(review.status).toBe(200);
    const timeline = review.body.timeline as Array<{ seq: number; type: string; actor: { name: string } }>;
    expect(timeline.length).toBeGreaterThanOrEqual(4);
    for (let i = 1; i < timeline.length; i++) {
      expect(timeline[i].seq).toBeGreaterThan(timeline[i - 1].seq);
    }

    // Clear restores clean baseline
    const cleared = await request(app.app).delete('/api/dev/bugs');
    expect(cleared.status).toBe(200);
    expect(cleared.body.active).toEqual([]);
  });
});
