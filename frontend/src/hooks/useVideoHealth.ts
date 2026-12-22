import { useEffect, useRef, useState, type RefObject } from 'react';
import { evaluateFreshness, type FreshnessState } from '@cockpit/protocol';
import type { WhepState } from '../components/whep';

export interface VideoHealth {
  freshness: FreshnessState;
  detail: string;
  fps: number;
  width: number;
  height: number;
  lastFramePaintedAt: number | null;
}

type VideoWithRVFC = HTMLVideoElement & {
  requestVideoFrameCallback?: (cb: (now: number, metadata: { presentedFrames?: number; mediaTime?: number }) => void) => number;
  cancelVideoFrameCallback?: (handle: number) => void;
  getVideoPlaybackQuality?: () => { totalVideoFrames?: number; droppedVideoFrames?: number };
};

export function useVideoHealth(
  videoRef: RefObject<HTMLVideoElement | null>,
  enabled: boolean,
  whepState: WhepState,
  viewerConnected: boolean,
  bypassHonesty = false,
  streamKey?: string | null,
): VideoHealth {
  const [health, setHealth] = useState<VideoHealth>({
    freshness: enabled ? 'delayed' : 'unavailable',
    detail: '',
    fps: 0,
    width: 0,
    height: 0,
    lastFramePaintedAt: null,
  });

  const frameSamplesRef = useRef<Array<{ t: number; count: number }>>([]);
  const lastFramePaintedAtRef = useRef<number | null>(null);
  const lastMediaTimeRef = useRef(-1);
  const lastTotalFramesRef = useRef(-1);
  const whepStateRef = useRef<WhepState>(whepState);
  whepStateRef.current = whepState;
  const viewerConnectedRef = useRef(viewerConnected);
  viewerConnectedRef.current = viewerConnected;
  const bypassHonestyRef = useRef(bypassHonesty);
  bypassHonestyRef.current = bypassHonesty;

  useEffect(() => {
    frameSamplesRef.current = [];
    lastFramePaintedAtRef.current = null;
    lastMediaTimeRef.current = -1;
    lastTotalFramesRef.current = -1;

    if (!enabled) {
      setHealth({ freshness: 'unavailable', detail: '', fps: 0, width: 0, height: 0, lastFramePaintedAt: null });
      return;
    }

    setHealth({ freshness: 'delayed', detail: 'Connecting', fps: 0, width: 0, height: 0, lastFramePaintedAt: null });

    const recordFrames = (count: number) => {
      const t = Date.now();
      lastFramePaintedAtRef.current = t;
      const arr = frameSamplesRef.current;
      arr.push({ t, count: Math.max(1, count) });
      const cutoff = t - 2000;
      while (arr.length > 0 && arr[0].t < cutoff) arr.shift();
    };

    const el = videoRef.current as VideoWithRVFC | null;
    const hasQualityApi = Boolean(el && typeof el.getVideoPlaybackQuality === 'function');
    const hasRVFC = Boolean(el && typeof el.requestVideoFrameCallback === 'function');
    let rvfcId: number | null = null;
    let cancelled = false;

    // Reusable 16x9 offscreen canvas for duplicate-frame pixel watchdog
    let pixelCanvas: HTMLCanvasElement | null = null;
    let pixelCtx: CanvasRenderingContext2D | null = null;
    let lastLumaChecksum: string | null = null;
    let identicalLumaCount = 0;
    let lastPixelCheckAt = 0;
    let pixelFrozen = false;

    const samplePixelFreeze = (v: HTMLVideoElement, now: number): boolean => {
      if (now - lastPixelCheckAt < 1500) return pixelFrozen;
      lastPixelCheckAt = now;
      if (v.videoWidth === 0 || v.videoHeight === 0) return false;
      try {
        if (!pixelCanvas) {
          pixelCanvas = document.createElement('canvas');
          pixelCanvas.width = 16;
          pixelCanvas.height = 9;
          pixelCtx = pixelCanvas.getContext('2d', { willReadFrequently: true });
        }
        if (!pixelCtx) return false;
        pixelCtx.drawImage(v, 0, 0, 16, 9);
        const data = pixelCtx.getImageData(0, 0, 16, 9).data;
        let checksum = '';
        for (let i = 0; i < data.length; i += 4) {
          const luma = Math.round(0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]);
          checksum += `${luma.toString(36)},`;
        }
        if (lastLumaChecksum !== null && checksum === lastLumaChecksum) {
          identicalLumaCount += 1;
          if (identicalLumaCount >= 2) pixelFrozen = true;
        } else {
          lastLumaChecksum = checksum;
          identicalLumaCount = 0;
          pixelFrozen = false;
        }
      } catch {
        // Canvas unavailable (e.g., jsdom or tainted frame): do not falsely flag frozen.
        pixelFrozen = false;
      }
      return pixelFrozen;
    };

    if (!hasQualityApi && hasRVFC && el) {
      const onFrame = (_now: number, meta: { presentedFrames?: number; mediaTime?: number }) => {
        if (cancelled) return;
        const mt = meta?.mediaTime ?? -1;
        const pf = meta?.presentedFrames ?? -1;
        const prevPf = lastTotalFramesRef.current;
        if (mt !== lastMediaTimeRef.current || pf !== prevPf) {
          const delta = pf >= 0 && prevPf >= 0 && pf > prevPf ? pf - prevPf : 1;
          lastMediaTimeRef.current = mt;
          lastTotalFramesRef.current = pf;
          if (!pixelFrozen) recordFrames(delta);
        }
        rvfcId = el.requestVideoFrameCallback!(onFrame);
      };
      rvfcId = el.requestVideoFrameCallback!(onFrame);
    }

    const interval = setInterval(() => {
      const now = Date.now();
      const v = videoRef.current as VideoWithRVFC | null;
      if (v) {
        const isFrozenPixels = samplePixelFreeze(v, now);
        const q = typeof v.getVideoPlaybackQuality === 'function' ? v.getVideoPlaybackQuality() : undefined;
        const effectiveFrames = q ? Math.max(0, (q.totalVideoFrames ?? 0) - (q.droppedVideoFrames ?? 0)) : -1;
        if (effectiveFrames >= 0) {
          const prev = lastTotalFramesRef.current;
          if (prev < 0 || effectiveFrames < prev) {
            // Seed baseline or reset on stream switch when frame counters drop back toward zero.
            lastTotalFramesRef.current = effectiveFrames;
          } else if (effectiveFrames > prev) {
            lastTotalFramesRef.current = effectiveFrames;
            if (!isFrozenPixels) recordFrames(effectiveFrames - prev);
          }
        } else if (!hasRVFC) {
          const ct = v.currentTime;
          if (ct > 0 && ct !== lastMediaTimeRef.current) {
            lastMediaTimeRef.current = ct;
            if (!isFrozenPixels) recordFrames(1);
          }
        }
      }

      const cutoff = now - 2000;
      const arr = frameSamplesRef.current;
      while (arr.length > 0 && arr[0].t < cutoff) arr.shift();
      let fps = 0;
      if (arr.length > 0) {
        const totalFrames = arr.reduce((acc, s) => acc + s.count, 0);
        const spanSec = Math.max(0.5, Math.min(2, (now - arr[0].t) / 1000));
        fps = Math.round((totalFrames / spanSec) * 10) / 10;
      }
      const width = v?.videoWidth ?? 0;
      const height = v?.videoHeight ?? 0;
      const lastPainted = lastFramePaintedAtRef.current;
      const curWhep = whepStateRef.current;

      if (bypassHonestyRef.current && enabled) {
        setHealth({ freshness: 'live', detail: fps > 0 ? `${Math.round(fps)} fps` : '', fps, width, height, lastFramePaintedAt: lastPainted });
        return;
      }

      // Decouple WebRTC media liveness from unrelated Socket.IO signaling restarts,
      // while always honoring browser offline state (navigator.onLine === false).
      const browserOnline = typeof navigator === 'undefined' || navigator.onLine !== false;
      const effectiveConnected = browserOnline && (curWhep !== 'reconnecting' || viewerConnectedRef.current);

      const freshness = evaluateFreshness({
        now,
        viewerConnected: effectiveConnected,
        available: enabled,
        lastReceivedAt: lastPainted,
        kind: 'video',
        videoMetrics: {
          whepState: enabled ? curWhep : 'off',
          lastFramePaintedAt: lastPainted,
          fps,
          width,
        },
      });

      let detail = '';
      if (freshness === 'stale' && lastPainted !== null) {
        detail = `Frozen · ${Math.max(1, Math.floor((now - lastPainted) / 1000))}s`;
      } else if (freshness === 'delayed') {
        if (width > 0 && width < 480) detail = `${height || Math.round((width * 9) / 16)}p`;
        else if (fps > 0 && fps < 8) detail = `${Math.round(fps)} fps`;
        else detail = 'Connecting';
      } else if (freshness === 'live' && fps > 0) {
        detail = `${Math.round(fps)} fps`;
      } else if (freshness === 'disconnected') {
        detail = curWhep === 'reconnecting' ? 'Reconnecting' : '';
      }

      setHealth({ freshness, detail, fps, width, height, lastFramePaintedAt: lastPainted });
    }, 500);

    return () => {
      cancelled = true;
      clearInterval(interval);
      if (rvfcId !== null && el?.cancelVideoFrameCallback) {
        el.cancelVideoFrameCallback(rvfcId);
      }
    };
  }, [videoRef, enabled, streamKey]);

  return health;
}
