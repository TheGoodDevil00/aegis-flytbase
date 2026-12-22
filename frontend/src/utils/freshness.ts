import type { FreshnessState } from '@cockpit/protocol';

export const FRESHNESS_LABELS: Record<FreshnessState, string> = {
  live: 'Live',
  delayed: 'Delayed',
  stale: 'Stale',
  disconnected: 'Disconnected',
  unavailable: 'Unavailable',
};

export function formatAgeSeconds(ageMs: number): string {
  const sec = Math.max(0, Math.floor(ageMs / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ${sec % 60}s`;
  const hr = Math.floor(min / 60);
  return `${hr}h ${min % 60}m`;
}

export function formatElapsedHms(elapsedSeconds: number): string {
  const clamped = Math.max(0, Math.floor(elapsedSeconds));
  const h = Math.floor(clamped / 3600);
  const m = Math.floor((clamped % 3600) / 60);
  const s = clamped % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function formatFreshnessDetail(
  state: FreshnessState,
  lastReceivedAt: number | null,
  now: number,
  lastLagMs?: number,
  customDetail?: string,
): string {
  if (customDetail) return customDetail;
  if (state === 'unavailable') return '';
  if (state === 'delayed' && lastLagMs !== undefined && lastLagMs >= 1200) {
    return `+${(lastLagMs / 1000).toFixed(1)}s`;
  }
  if (lastReceivedAt === null) return '';
  return formatAgeSeconds(now - lastReceivedAt);
}

export function humanizeKey(key: string): string {
  return key
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .replace(/\bPpm\b/g, 'ppm')
    .replace(/\bMv\b/g, 'mV')
    .replace(/\bGps\b/g, 'GPS')
    .replace(/\bRlt\b/g, 'RLT')
    .replace(/\bAgl\b/g, 'AGL')
    .replace(/\bAsl\b/g, 'ASL');
}
