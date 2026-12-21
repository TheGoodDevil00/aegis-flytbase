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
  getVideoPlaybackQuality?: () => { totalVideoFrames?: number };
};

export function useVideoHealth(
  videoRef: RefObject<HTMLVideoElement | null>,
  enabled: boolean,
  whepState: WhepState,
  viewerConnected: boolean,
  bypassHonesty = false,
): VideoHealth {
  const [health, setHealth] = useState<VideoHealth>({
    freshness: enabled ? 'delayed' : 'unavailable',
    detail: '',
    fps: 0,
    width: 0,
    height: 0,
    lastFramePaintedAt: null,
  });

  const frameTimesRef = useRef<number[]>([]);
  const lastFramePaintedAtRef = useRef<number | null>(null);
  const lastMediaTimeRef = useRef(-1);
  const lastPresentedRef = useRef(-1);

  useEffect(() => {
    frameTimesRef.current = [];
    lastFramePaintedAtRef.current = null;
    lastMediaTimeRef.current = -1;
    lastPresentedRef.current = -1;

    if (!enabled) {
      setHealth({ freshness: 'unavailable', detail: '', fps: 0, width: 0, height: 0, lastFramePaintedAt: null });
      return;
    }

    const recordFrame = () => {
      const t = Date.now();
      lastFramePaintedAtRef.current = t;
      const arr = frameTimesRef.current;
      arr.push(t);
      const cutoff = t - 2000;
      while (arr.length > 0 && arr[0] < cutoff) arr.shift();
    };

    const el = videoRef.current as VideoWithRVFC | null;
    const hasRVFC = Boolean(el && typeof el.requestVideoFrameCallback === 'function');
    let rvfcId: number | null = null;
    let cancelled = false;

    if (hasRVFC && el) {
      const onFrame = (_now: number, meta: { presentedFrames?: number; mediaTime?: number }) => {
        if (cancelled) return;
        const mt = meta?.mediaTime ?? -1;
        const pf = meta?.presentedFrames ?? -1;
        if (mt !== lastMediaTimeRef.current || pf !== lastPresentedRef.current) {
          lastMediaTimeRef.current = mt;
          lastPresentedRef.current = pf;
          recordFrame();
        }
        rvfcId = el.requestVideoFrameCallback!(onFrame);
      };
      rvfcId = el.requestVideoFrameCallback!(onFrame);
    }

    const interval = setInterval(() => {
      const now = Date.now();
      const v = videoRef.current as VideoWithRVFC | null;
      if (!hasRVFC && v) {
        const qualityFrames = v.getVideoPlaybackQuality?.()?.totalVideoFrames ?? -1;
        const ct = v.currentTime;
        if (
          (qualityFrames > 0 && qualityFrames !== lastPresentedRef.current) ||
          (ct > 0 && ct !== lastMediaTimeRef.current)
        ) {
          if (qualityFrames > 0) lastPresentedRef.current = qualityFrames;
          if (ct > 0) lastMediaTimeRef.current = ct;
          recordFrame();
        }
      }

      const cutoff = now - 2000;
      const arr = frameTimesRef.current;
      while (arr.length > 0 && arr[0] < cutoff) arr.shift();
      const fps = arr.length > 0 ? Math.round((arr.length / 2) * 10) / 10 : 0;
      const width = v?.videoWidth ?? 0;
      const height = v?.videoHeight ?? 0;
      const lastPainted = lastFramePaintedAtRef.current;

      if (bypassHonesty && enabled) {
        setHealth({ freshness: 'live', detail: fps > 0 ? `${Math.round(fps)} fps` : '', fps, width, height, lastFramePaintedAt: lastPainted });
        return;
      }

      const freshness = evaluateFreshness({
        now,
        viewerConnected,
        available: enabled,
        lastReceivedAt: lastPainted,
        kind: 'video',
        videoMetrics: {
          whepState: enabled ? whepState : 'off',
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
        detail = whepState === 'reconnecting' ? 'Reconnecting' : '';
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
  }, [videoRef, enabled, whepState, viewerConnected, bypassHonesty]);

  return health;
}
