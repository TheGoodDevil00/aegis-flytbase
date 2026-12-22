export type InvariantLevel = 1 | 2 | 3;

export interface ProbeViolation {
  invariantId: string;
  level: InvariantLevel;
  category: string;
  requirementIds: string[];
  summary: string;
  expected: string;
  observed: string;
  reproSteps: string[];
  screenshotPath?: string;
  evidence?: Record<string, unknown>;
  timestamp: string;
}

export interface SymbolicEntity {
  id: string;
  shown: boolean;
  labelText: string | null;
  cartographic: { latitude: number; longitude: number; height: number } | null;
  canvasXY: { x: number; y: number } | null;
}

export interface VideoPerceptionSample {
  enabled: boolean;
  videoWidth: number;
  videoHeight: number;
  paintedFrames: number;
  effectiveFps: number;
  meanPixelDelta: number;
  dHashStart: string;
  dHashEnd: string;
  meanRgbStart: [number, number, number];
  meanRgbEnd: [number, number, number];
  streamTrackId: string | null;
  streamUrlAttr: string | null;
  headerText: string;
  freshnessPillText: string;
  freshnessState: string;
  canvasCaptureError: boolean;
}

export interface SymbolicGuiSnapshot {
  url: string;
  viewport: { width: number; height: number };
  freshnessPills: Record<string, { text: string; state: string }>;
  entityCount: number;
  visibleTextSample: string[];
  hasHorizontalOverflow: boolean;
}

export type ExpectedFaultKind = 'video-fault' | 'offline-client' | 'expected-auth-denial';

export interface ProbeContext {
  appUrl: string;
  apiUrl: string;
  reportDir: string;
  runId: string;
  violations: ProbeViolation[];
  checksRun: number;
  checksPassed: number;
  recordCheck: (passed: boolean, violation?: Omit<ProbeViolation, 'timestamp'>) => void;
  withExpectedFault: <T>(kind: ExpectedFaultKind, fn: () => Promise<T>) => Promise<T>;
}

export interface QaReport {
  runId: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  appUrl: string;
  apiUrl: string;
  verdict: 'HEALTHY' | 'UNHEALTHY';
  checksRun: number;
  checksPassed: number;
  violations: ProbeViolation[];
}

export function haversineM(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371000;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

export async function safeScreenshot(
  page: { screenshot: (opts: { path: string; fullPage?: boolean }) => Promise<unknown> },
  reportDir: string,
  name: string,
): Promise<string | undefined> {
  try {
    const file = `${reportDir}/${name.replace(/[^a-zA-Z0-9_-]+/g, '_')}.png`;
    await page.screenshot({ path: file, fullPage: false });
    return file;
  } catch {
    return undefined;
  }
}
