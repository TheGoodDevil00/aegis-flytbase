import { useEffect, useRef, useState } from 'react';
import { useVideoHealth } from '../hooks/useVideoHealth';
import { socketClient } from '../socket/socket-client';
import { useIncidentStore } from '../store/incident.store';
import { useTelemetryStore } from '../store/telemetry.store';
import { TESTIDS } from '../testids';
import { FreshnessPill } from './FreshnessPill';
import { IconCameraCapture, IconVideoOff } from './Icons';
import { playWhep, type WhepState } from './whep';

export interface VideoTileProps {
  onCaptureFrame?: (dataUrl: string, deviceId: string) => void;
}

function escapeXml(str: string): string {
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function makeFallbackSnapshot(deviceName: string): string {
  const safeName = escapeXml(deviceName);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360">
    <rect width="640" height="360" fill="#111113"/>
    <rect x="16" y="16" width="608" height="328" fill="none" stroke="#ffffff26" stroke-width="1"/>
    <text x="320" y="172" text-anchor="middle" fill="#ffffffd6" font-family="ui-monospace,monospace" font-size="18">${safeName} frame snapshot</text>
    <text x="320" y="200" text-anchor="middle" fill="#ffffff8a" font-family="ui-monospace,monospace" font-size="13">${new Date().toISOString()}</text>
  </svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

export function VideoTile({ onCaptureFrame }: VideoTileProps = {}) {
  const selected = useTelemetryStore((s) => s.selectedDeviceId);
  const devices = useTelemetryStore((s) => s.devices);
  const device = devices.find((d) => d.id === selected);
  const droneId = device?.type === 'drone' ? device.id : device?.droneId;
  const video = useTelemetryStore((s) => (droneId ? s.data[droneId]?.video : undefined));
  const battery = useTelemetryStore((s) => (droneId ? s.data[droneId]?.battery : undefined));
  const lowBandwidthMode = useIncidentStore((s) => s.lowBandwidthMode);
  const setLowBandwidthMode = useIncidentStore((s) => s.setLowBandwidthMode);
  const runtimeFlags = useIncidentStore((s) => s.__runtimeFlags);

  const videoRef = useRef<HTMLVideoElement>(null);
  const [state, setState] = useState<WhepState>('connecting');
  const [viewerConnected, setViewerConnected] = useState(() => socketClient.status === 'connected');
  const [stuckUrl, setStuckUrl] = useState<string | null>(null);

  useEffect(() => {
    setViewerConnected(socketClient.status === 'connected');
    return socketClient.onStatus((s) => setViewerConnected(s === 'connected'));
  }, []);

  const enabled = video?.enabled === true && !!video.url && !lowBandwidthMode;
  const switchStuckBug = runtimeFlags.has('BUG-L2-VIDEO-SWITCH-STUCK');
  const frozenLooksLiveBug = runtimeFlags.has('BUG-L2-FROZEN-LOOKS-LIVE');

  useEffect(() => {
    if (!switchStuckBug) {
      setStuckUrl(video?.url ?? null);
    } else if (!stuckUrl && video?.url) {
      setStuckUrl(video.url);
    }
  }, [switchStuckBug, video?.url, stuckUrl]);

  const activeStreamUrl = switchStuckBug ? (stuckUrl ?? video?.url ?? null) : (video?.url ?? null);

  useEffect(() => {
    const el = videoRef.current;
    if (!enabled || !el || !activeStreamUrl) return;
    return playWhep(activeStreamUrl, el, setState);
  }, [enabled, activeStreamUrl]);

  const health = useVideoHealth(videoRef, enabled, state, viewerConnected, frozenLooksLiveBug, activeStreamUrl);
  const legacyLabel = lowBandwidthMode
    ? 'paused'
    : !enabled
      ? 'off'
      : health.freshness === 'live'
        ? 'live'
        : health.freshness === 'disconnected'
          ? 'reconnecting'
          : health.freshness;

  const capture = () => {
    if (!onCaptureFrame || !droneId) return;
    const el = videoRef.current;
    if (el && el.videoWidth > 0 && el.videoHeight > 0) {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = Math.min(640, el.videoWidth);
        canvas.height = Math.round((canvas.width / el.videoWidth) * el.videoHeight);
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.drawImage(el, 0, 0, canvas.width, canvas.height);
          onCaptureFrame(canvas.toDataURL('image/jpeg', 0.72), droneId);
          return;
        }
      } catch {
        // Fallback to tactical placeholder snapshot below
      }
    }
    onCaptureFrame(makeFallbackSnapshot(device?.name ?? droneId), droneId);
  };

  return (
    <div className="video-tile">
      <div className="video-header">
        <div className="video-header-left">
          <span>FPV{device?.name ? ` · ${device.name}` : ''}</span>
          {lowBandwidthMode ? (
            <span className="fresh-pill fresh-unavailable" data-testid={TESTIDS.videoFreshnessPill} data-freshness="unavailable">
              Paused · Data Saver
            </span>
          ) : (
            <FreshnessPill state={health.freshness} detail={health.detail} testId={TESTIDS.videoFreshnessPill} />
          )}
        </div>
        <div className="video-header-right">
          {onCaptureFrame && droneId && (
            <button
              type="button"
              className="btn-ghost"
              style={{ padding: 4, minWidth: 28, minHeight: 28, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}
              title="Capture frame"
              aria-label="Capture frame"
              onClick={capture}
            >
              <IconCameraCapture size={14} />
            </button>
          )}
          <span className={`muted video-state video-state-${legacyLabel}`} data-testid={TESTIDS.videoState} style={{ fontSize: 11 }}>
            {legacyLabel}
          </span>
        </div>
      </div>

      {battery?.percent !== undefined && battery.percent <= 20 && device && (
        <div className="video-low-battery">
          {device.name} battery at {Math.round(battery.percent)}% — returning to dock soon
        </div>
      )}

      {lowBandwidthMode ? (
        <div className="video-paused-box" data-testid={TESTIDS.videoPlayer} data-state="paused">
          <IconVideoOff size={18} />
          <span>Video paused to preserve map and messages</span>
          <button type="button" className="btn btn-small" onClick={() => setLowBandwidthMode(false)}>
            Resume feed
          </button>
        </div>
      ) : enabled ? (
        <video
          key={activeStreamUrl ?? 'none'}
          data-testid={TESTIDS.videoPlayer}
          data-state={state}
          data-stream-url={activeStreamUrl ?? ''}
          ref={videoRef}
          autoPlay
          muted
          playsInline
          className="video-player"
        />
      ) : (
        <div className="video-placeholder" data-testid={TESTIDS.videoPlayer} data-state="off">
          Video off
        </div>
      )}
    </div>
  );
}
