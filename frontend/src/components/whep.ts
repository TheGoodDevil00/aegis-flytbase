export type WhepState = 'connecting' | 'playing' | 'reconnecting';

const RETRY_MS = 1500;
const STALL_MS = 4000;

function waitForIceGathering(pc: RTCPeerConnection, timeoutMs = 3000): Promise<void> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      pc.removeEventListener('icegatheringstatechange', check);
      clearTimeout(timer);
      resolve();
    };
    const check = () => {
      if (pc.iceGatheringState === 'complete') done();
    };
    const timer = setTimeout(done, timeoutMs);
    pc.addEventListener('icegatheringstatechange', check);
  });
}

async function openSession(
  url: string,
  video: HTMLVideoElement,
  signal: AbortSignal,
  isCancelled: () => boolean,
  onPlaying: () => void,
): Promise<{ pc: RTCPeerConnection; sessionUrl: string | null }> {
  const pc = new RTCPeerConnection({ iceServers: [] });
  pc.addTransceiver('video', { direction: 'recvonly' });
  pc.ontrack = (e) => {
    if (isCancelled()) {
      pc.close();
      return;
    }
    video.srcObject = e.streams[0] ?? new MediaStream([e.track]);
    void video.play().catch(() => undefined);
    onPlaying();
  };
  const offer = await pc.createOffer();
  if (isCancelled()) {
    pc.close();
    throw new DOMException('Aborted', 'AbortError');
  }
  await pc.setLocalDescription(offer);
  await waitForIceGathering(pc);
  if (isCancelled()) {
    pc.close();
    throw new DOMException('Aborted', 'AbortError');
  }
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/sdp' },
    body: pc.localDescription?.sdp ?? offer.sdp,
    signal,
  });
  if (!res.ok) {
    pc.close();
    throw new Error(`WHEP ${res.status}`);
  }
  const loc = res.headers.get('location');
  const sessionUrl = loc ? new URL(loc, url).toString() : null;
  await pc.setRemoteDescription({ type: 'answer', sdp: await res.text() });
  return { pc, sessionUrl };
}

/**
 * Plays a WHEP stream and keeps it alive: any failure (path missing, peer
 * connection dropped, frames stalled) triggers a reconnect after a short pause,
 * forever, until the returned cleanup runs. That is what makes video faults
 * injected from the dashboard recover on their own.
 */
export function playWhep(url: string, video: HTMLVideoElement, onState: (s: WhepState) => void): () => void {
  let pc: RTCPeerConnection | null = null;
  let sessionUrl: string | null = null;
  let activeAbort: AbortController | null = null;
  let cancelled = false;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let stallTimer: ReturnType<typeof setInterval> | null = null;
  let lastProgress = Date.now();
  let lastFrames = -1;
  let lastTime = -1;
  let first = true;

  const closePc = () => {
    if (stallTimer) clearInterval(stallTimer);
    stallTimer = null;
    if (activeAbort) {
      activeAbort.abort();
      activeAbort = null;
    }
    const peer = pc;
    pc = null;
    const target = sessionUrl;
    sessionUrl = null;
    if (target && peer && (peer.connectionState === 'connected' || peer.connectionState === 'connecting')) {
      // Send WHEP DELETE before closing DTLS so MediaMTX doesn't tear down the session first and return 404.
      void fetch(target, { method: 'DELETE' })
        .catch(() => undefined)
        .finally(() => peer.close());
    } else {
      peer?.close();
    }
  };

  const scheduleRetry = () => {
    if (cancelled || retryTimer) return;
    closePc();
    onState('reconnecting');
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void connect();
    }, RETRY_MS);
  };

  const watchStall = () => {
    if (stallTimer) clearInterval(stallTimer);
    lastFrames = -1;
    lastTime = -1;
    lastProgress = Date.now();
    stallTimer = setInterval(() => {
      const q = (video as HTMLVideoElement & { getVideoPlaybackQuality?: () => { totalVideoFrames?: number } }).getVideoPlaybackQuality?.();
      if (q && typeof q.totalVideoFrames === 'number') {
        if (q.totalVideoFrames !== lastFrames) {
          lastFrames = q.totalVideoFrames;
          lastProgress = Date.now();
        } else if (Date.now() - lastProgress > STALL_MS) {
          scheduleRetry();
        }
        return;
      }
      if (video.currentTime !== lastTime) {
        lastTime = video.currentTime;
        lastProgress = Date.now();
      } else if (Date.now() - lastProgress > STALL_MS) {
        scheduleRetry();
      }
    }, 1000);
  };

  const connect = async () => {
    if (cancelled) return;
    onState(first ? 'connecting' : 'reconnecting');
    first = false;
    const ac = new AbortController();
    activeAbort = ac;
    try {
      const next = await openSession(
        url,
        video,
        ac.signal,
        () => cancelled || ac.signal.aborted,
        () => {
          onState('playing');
          watchStall();
        },
      );
      if (cancelled || ac.signal.aborted) {
        next.pc.close();
        if (next.sessionUrl) void fetch(next.sessionUrl, { method: 'DELETE' }).catch(() => undefined);
        return;
      }
      pc = next.pc;
      sessionUrl = next.sessionUrl;
      pc.onconnectionstatechange = () => {
        if (pc && ['failed', 'disconnected', 'closed'].includes(pc.connectionState)) scheduleRetry();
      };
    } catch {
      scheduleRetry();
    }
  };

  void connect();

  return () => {
    cancelled = true;
    if (retryTimer) clearTimeout(retryTimer);
    closePc();
    video.srcObject = null;
  };
}
