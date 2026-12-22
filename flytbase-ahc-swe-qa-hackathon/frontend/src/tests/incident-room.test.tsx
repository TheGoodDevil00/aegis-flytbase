import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { IncidentMessage, Participant, SitRepDigest } from '@cockpit/protocol';
import { FlashOrderBanner } from '../components/FlashOrderBanner';
import { SitRepModal } from '../components/SitRepModal';
import { IncidentReviewPage } from '../pages/IncidentReviewPage';
import { JoinIncidentPage } from '../pages/JoinIncidentPage';
import { useIncidentStore } from '../store/incident.store';
import { TESTIDS } from '../testids';

vi.mock('../components/CesiumMap', () => ({
  CesiumMap: () => <div data-testid="mock-cesium-map" />,
}));

describe('incident UI components and flows', () => {
  beforeEach(() => {
    useIncidentStore.getState().reset();
    vi.restoreAllMocks();
  });

  it('prevents double-submit on JoinIncidentPage with synchronous flight lock', async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        await new Promise((r) => setTimeout(r, 30));
        return new Response(
          JSON.stringify({
            incident: { id: 'inc-1', title: 'Fire', status: 'active' },
            participant: { id: 'prt-1', name: 'Capt. Rao', role: 'fire' },
            participantToken: 'tok-1',
            reviewToken: 'rev-1',
          }),
          { status: 200, headers: { 'content-type': 'application/json', 'x-aegis-runtime-flags': '' } },
        );
      }
      return new Response(
        JSON.stringify({
          incidentId: 'inc-1',
          title: 'Warehouse 4 Chemical Fire',
          summary: 'Smoke reported',
          severity: 'critical',
          status: 'active',
          startedAt: Date.now(),
          location: { latitude: 18.5613, longitude: 73.6944 },
        }),
        { status: 200, headers: { 'content-type': 'application/json', 'x-aegis-runtime-flags': '' } },
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <MemoryRouter initialEntries={['/join/abc123']}>
        <Routes>
          <Route path="/join/:joinToken" element={<JoinIncidentPage />} />
          <Route path="/incidents/:incidentId" element={<div>Entered room</div>} />
        </Routes>
      </MemoryRouter>,
    );

    await screen.findByText('Warehouse 4 Chemical Fire');
    fireEvent.change(screen.getByTestId(TESTIDS.joinNameInput), { target: { value: 'Capt. Rao' } });
    const submitBtn = screen.getByTestId(TESTIDS.joinSubmitBtn);
    fireEvent.click(submitBtn);
    fireEvent.click(submitBtn);

    await waitFor(() => expect(screen.getByText('Entered room')).toBeTruthy());
    const postCalls = fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST');
    expect(postCalls).toHaveLength(1);
  });

  it('renders FlashOrderBanner acknowledgement counts and fires onAck', () => {
    const order: IncidentMessage = {
      id: 'msg-1',
      clientMsgId: 'cm-1',
      incidentId: 'inc-1',
      seq: 5,
      scope: 'everyone',
      priority: 'urgent_order',
      text: 'All crews pull back north',
      sender: { id: 'owner', name: 'Cmdr', role: 'command' },
      createdAt: Date.now(),
      deliveredTo: ['owner', 'p1', 'p2'],
      ackedBy: ['p2'],
    };
    const participants: Participant[] = [
      { id: 'owner', incidentId: 'inc-1', name: 'Cmdr', role: 'command', deviceMode: 'command', isOwner: true, connected: true, joinedAt: 1, leftAt: null, lastSeenAt: 1, location: null, locationUpdatedAt: null, lastMovedAt: null, stationaryAlert: false },
      { id: 'p1', incidentId: 'inc-1', name: 'Capt. Rao', role: 'fire', deviceMode: 'field', isOwner: false, connected: true, joinedAt: 1, leftAt: null, lastSeenAt: 1, location: null, locationUpdatedAt: null, lastMovedAt: null, stationaryAlert: false },
      { id: 'p2', incidentId: 'inc-1', name: 'Lead Nair', role: 'paramedics', deviceMode: 'field', isOwner: false, connected: true, joinedAt: 1, leftAt: null, lastSeenAt: 1, location: null, locationUpdatedAt: null, lastMovedAt: null, stationaryAlert: false },
    ];
    const onAck = vi.fn();
    render(<FlashOrderBanner order={order} participants={participants} selfParticipantId="p1" onAck={onAck} />);
    expect(screen.getByTestId(TESTIDS.flashOrderAckCount).textContent).toContain('Acknowledged 1/2');
    fireEvent.click(screen.getByTestId(TESTIDS.flashOrderAckBtn));
    expect(onAck).toHaveBeenCalledWith('msg-1');
  });

  it('renders SitRepModal and read-only IncidentReviewPage scrubber', async () => {
    const digest: SitRepDigest = {
      incident: {
        id: 'inc-1',
        title: 'Tank Leak',
        summary: '',
        severity: 'major',
        status: 'active',
        location: { latitude: 18.56, longitude: 73.69 },
        assignedDroneIds: ['drone-1'],
        startedAt: 1000,
        endedAt: null,
        ownerParticipantId: 'owner',
        latestSeq: 2,
      },
      generatedAt: 61000,
      elapsedSeconds: 60,
      activeParticipantsByRole: { fire: 2 },
      disconnectedCount: 0,
      activeUrgentOrders: [],
      activeHazardsAndZones: [],
      airborneDrones: [],
      keyMilestones: [],
    };
    const { unmount } = render(<SitRepModal digest={digest} onClose={() => undefined} />);
    expect(screen.getByTestId(TESTIDS.sitrepModal).textContent).toContain('Situation brief');
    expect(screen.getByTestId(TESTIDS.sitrepModal).textContent).toContain('Fire Dept: 2');
    unmount();

    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            incident: { ...digest.incident, status: 'closed', endedAt: 120000 },
            participants: [],
            annotations: [],
            messages: [],
            observations: [],
            droneRequests: [],
            timeline: [
              { id: 'e1', incidentId: 'inc-1', seq: 1, timestamp: 1000, type: 'incident.started', actor: { id: 'owner', name: 'Cmdr', role: 'command' }, summary: 'Started incident', payload: {} },
            ],
            keyframes: [],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      ),
    );

    render(
      <MemoryRouter initialEntries={['/review/inc-1?token=rev']}>
        <Routes>
          <Route path="/review/:incidentId" element={<IncidentReviewPage />} />
        </Routes>
      </MemoryRouter>,
    );

    await screen.findByTestId(TESTIDS.reviewPage);
    expect(screen.getByTestId(TESTIDS.reviewPage).textContent).toContain('Post-incident record · Read-only');
    expect(screen.getByTestId(TESTIDS.reviewScrubber)).toBeTruthy();
  });

  it('queues offline messages in outbox without pretending immediate delivery', async () => {
    const store = useIncidentStore.getState();
    store.setSession({
      incidentId: 'inc-1',
      participantId: 'p1',
      participantToken: 'tok-1',
    });
    store.hydrateFromBundle({
      incident: {
        id: 'inc-1',
        title: 'Offline test',
        summary: '',
        severity: 'critical',
        status: 'active',
        location: { latitude: 18.56, longitude: 73.69 },
        assignedDroneIds: [],
        startedAt: Date.now(),
        endedAt: null,
        ownerParticipantId: 'p1',
        latestSeq: 1,
      },
      selfParticipantId: 'p1',
      roleMode: 'live_participant',
      participants: [
        { id: 'p1', incidentId: 'inc-1', name: 'Lead Nair', role: 'paramedics', deviceMode: 'field', isOwner: false, connected: false, joinedAt: 1, leftAt: null, lastSeenAt: 1, location: null, locationUpdatedAt: null, lastMovedAt: null, stationaryAlert: false },
      ],
      annotations: [],
      messages: [],
      observations: [],
      droneRequests: [],
      recentEvents: [],
      devices: [],
    });

    await store.sendMessage({ scope: 'everyone', text: 'Staging ambulance at West Gate' });
    const after = useIncidentStore.getState();
    expect(after.outbox).toHaveLength(1);
    expect(after.messages[0].text).toBe('Staging ambulance at West Gate');
    expect(after.queuedMessageIds.has(after.messages[0].clientMsgId)).toBe(true);
  });

  it('computes accurate CommsPanel denominators for everyone/team/direct and preserves input on send error', async () => {
    const { CommsPanel } = await import('../components/CommsPanel');
    const participants: Participant[] = [
      { id: 'p1', incidentId: 'inc-1', name: 'Cmdr', role: 'command', deviceMode: 'command', isOwner: true, connected: true, joinedAt: 1, leftAt: null, lastSeenAt: 1, location: null, locationUpdatedAt: null, lastMovedAt: null, stationaryAlert: false },
      { id: 'p2', incidentId: 'inc-1', name: 'Rao', role: 'fire', deviceMode: 'field', isOwner: false, connected: true, joinedAt: 1, leftAt: null, lastSeenAt: 1, location: null, locationUpdatedAt: null, lastMovedAt: null, stationaryAlert: false },
      { id: 'p3', incidentId: 'inc-1', name: 'Kaur', role: 'fire', deviceMode: 'field', isOwner: false, connected: true, joinedAt: 1, leftAt: null, lastSeenAt: 1, location: null, locationUpdatedAt: null, lastMovedAt: null, stationaryAlert: false },
      { id: 'p4', incidentId: 'inc-1', name: 'Nair', role: 'paramedics', deviceMode: 'field', isOwner: false, connected: true, joinedAt: 1, leftAt: null, lastSeenAt: 1, location: null, locationUpdatedAt: null, lastMovedAt: null, stationaryAlert: false },
    ];
    const messages: IncidentMessage[] = [
      { id: 'm1', clientMsgId: 'c1', incidentId: 'inc-1', seq: 1, scope: 'everyone', priority: 'normal', text: 'All hands', sender: { id: 'p1', name: 'Cmdr', role: 'command' }, createdAt: 1, deliveredTo: ['p1', 'p2'], ackedBy: [] },
      { id: 'm2', clientMsgId: 'c2', incidentId: 'inc-1', seq: 2, scope: 'team', targetRole: 'fire', priority: 'normal', text: 'Fire only', sender: { id: 'p1', name: 'Cmdr', role: 'command' }, createdAt: 2, deliveredTo: ['p1', 'p2'], ackedBy: [] },
      { id: 'm3', clientMsgId: 'c3', incidentId: 'inc-1', seq: 3, scope: 'direct', targetParticipantId: 'p4', priority: 'normal', text: 'Direct medic', sender: { id: 'p1', name: 'Cmdr', role: 'command' }, createdAt: 3, deliveredTo: ['p1'], ackedBy: [] },
    ];

    const onSend = vi.fn(async () => {
      throw new Error('Network offline');
    });

    render(
      <CommsPanel
        messages={messages}
        observations={[]}
        droneRequests={[]}
        participants={participants}
        selfParticipantId="p1"
        queuedMessageIds={new Set()}
        incidentLocation={{ latitude: 18.56, longitude: 73.69 }}
        isOwner
        onSendMessage={onSend}
        onAckMessage={() => undefined}
        onCreateObservation={async () => undefined}
        onCreateDroneRequest={async () => undefined}
        onUpdateDroneRequest={() => undefined}
        onFocusContext={() => undefined}
      />,
    );

    const panelText = screen.getByTestId(TESTIDS.commsPanel).textContent ?? '';
    expect(panelText).toContain('Delivered 2/4'); // everyone: 4 active
    expect(panelText).toContain('Delivered 2/3'); // team fire (p2,p3) + sender (p1) = 3
    expect(panelText).toContain('Delivered 1/2'); // direct sender + target = 2

    const input = screen.getByTestId(TESTIDS.commsInput) as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'Keep this text' } });
    fireEvent.click(screen.getByTestId(TESTIDS.commsSendBtn));

    await waitFor(() => expect(onSend).toHaveBeenCalled());
    await waitFor(() => expect(input.value).toBe('Keep this text'));
  });

  it('preserves concurrently enqueued outbox items and retries 503 transient errors during flushOutboxAndSync', async () => {
    const store = useIncidentStore.getState();
    store.setSession({
      incidentId: 'inc-1',
      participantId: 'p1',
      participantToken: 'tok-1',
    });
    store.hydrateFromBundle({
      incident: {
        id: 'inc-1',
        title: 'Flush test',
        summary: '',
        severity: 'critical',
        status: 'active',
        location: { latitude: 18.56, longitude: 73.69 },
        assignedDroneIds: [],
        startedAt: Date.now(),
        endedAt: null,
        ownerParticipantId: 'p1',
        latestSeq: 1,
      },
      selfParticipantId: 'p1',
      roleMode: 'live_participant',
      participants: [
        { id: 'p1', incidentId: 'inc-1', name: 'Lead Nair', role: 'paramedics', deviceMode: 'field', isOwner: false, connected: true, joinedAt: 1, leftAt: null, lastSeenAt: 1, location: null, locationUpdatedAt: null, lastMovedAt: null, stationaryAlert: false },
      ],
      annotations: [],
      messages: [],
      observations: [],
      droneRequests: [],
      recentEvents: [],
      devices: [],
    });

    // Queue item 1 offline
    useIncidentStore.setState((s) => ({
      outbox: [
        ...s.outbox,
        {
          id: 'out-1',
          kind: 'message',
          endpoint: '/api/incidents/inc-1/messages',
          method: 'POST',
          body: { clientMsgId: 'cm-1', scope: 'everyone', text: 'First queued' },
          createdAt: Date.now(),
        },
      ],
    }));

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL, init?: RequestInit) => {
        const href = String(url);
        if ((init?.method ?? 'GET') === 'GET' && href.includes('/api/incidents/inc-1')) {
          return new Response(
            JSON.stringify({
              incident: {
                id: 'inc-1',
                title: 'Flush test',
                summary: '',
                severity: 'critical',
                status: 'active',
                location: { latitude: 18.56, longitude: 73.69 },
                assignedDroneIds: [],
                startedAt: Date.now(),
                endedAt: null,
                ownerParticipantId: 'p1',
                latestSeq: 1,
              },
              participants: [],
              annotations: [],
              messages: [],
              observations: [],
              droneRequests: [],
              recentEvents: [],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        // Concurrently enqueue item 2 while item 1 fails with transient 503
        useIncidentStore.setState((s) => ({
          outbox: [
            ...s.outbox,
            {
              id: 'out-2',
              kind: 'message',
              endpoint: '/api/incidents/inc-1/messages',
              method: 'POST',
              body: { clientMsgId: 'cm-2', scope: 'everyone', text: 'Concurrent item' },
              createdAt: Date.now(),
            },
          ],
        }));
        return new Response(JSON.stringify({ error: 'service_unavailable' }), {
          status: 503,
          headers: { 'content-type': 'application/json' },
        });
      }),
    );

    await store.flushOutboxAndSync();
    const remainingIds = useIncidentStore.getState().outbox.map((o) => o.id);
    expect(remainingIds).toContain('out-1'); // retained due to retryable 503
    expect(remainingIds).toContain('out-2'); // concurrently added item NOT clobbered
  });

  it('preserves draftPoints when calling setSupersedesId', () => {
    const store = useIncidentStore.getState();
    store.setMapToolMode('hazard_zone');
    store.addDraftPoint({ latitude: 18.56, longitude: 73.69 });
    store.addDraftPoint({ latitude: 18.561, longitude: 73.691 });
    store.addDraftPoint({ latitude: 18.562, longitude: 73.69 });
    store.setSupersedesId('ann-old-1');

    const tool = useIncidentStore.getState().mapTool;
    expect(tool.supersedesId).toBe('ann-old-1');
    expect(tool.draftPoints).toHaveLength(3);
  });
});
