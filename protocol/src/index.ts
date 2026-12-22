export const ORG_ID = 'flytbase';

export type FlightStatus = 'standby' | 'taking_off' | 'in_flight' | 'landing';

export type DroneAttribute =
  | 'heartbeat'
  | 'global_position'
  | 'attitude'
  | 'battery'
  | 'flight_status'
  | 'alerts'
  | 'video';

export type DockAttribute = 'heartbeat' | 'dock';

export type TelemetryAttribute = DroneAttribute | DockAttribute;

export const DRONE_ATTRIBUTES: DroneAttribute[] = [
  'heartbeat',
  'global_position',
  'attitude',
  'battery',
  'flight_status',
  'alerts',
  'video',
];

export const DOCK_ATTRIBUTES: DockAttribute[] = ['heartbeat', 'dock'];

export function topic(orgId: string, deviceId: string, attribute: TelemetryAttribute | (string & {})): string {
  return `${orgId}/${deviceId}/telemetry/${attribute}`;
}

export interface ParsedTopic {
  orgId: string;
  deviceId: string;
  attribute: TelemetryAttribute | (string & {});
}

export function parseTopic(t: string): ParsedTopic | null {
  const parts = t.split('/');
  if (parts.length !== 4 || parts[2] !== 'telemetry' || !parts[0] || !parts[1] || !parts[3]) return null;
  return { orgId: parts[0], deviceId: parts[1], attribute: parts[3] as TelemetryAttribute | (string & {}) };
}

export interface HeartbeatPayload {
  connected: boolean;
  system_time: number;
  device_heartbeat_timestamp: number;
}

export interface GlobalPositionPayload {
  position: {
    latitude: number;
    longitude: number;
    height: number;
    elevation: number;
    gps_satellites: number;
  };
  speed: { horizontal: number; vertical: number };
  home_position: { latitude: number; longitude: number; distance: number };
  timestamp: number;
}

export interface AttitudePayload {
  roll: number;
  pitch: number;
  yaw: number;
}

export interface BatteryPayload {
  percent: number;
  voltage: number;
  temperature: number;
  remaining_flight_time: number;
}

export interface FlightStatusPayload {
  flight_status: FlightStatus;
  mode: 'auto' | 'manual';
  in_air: boolean;
  armed: boolean;
}

export interface AlertPayload {
  level: 'info' | 'warning' | 'error';
  code: string;
  message: string;
  timestamp: number;
}

export interface VideoPayload {
  enabled: boolean;
  url: string | null;
}

export type DockStatus = 'closed' | 'opening' | 'open' | 'closing';

export interface DockPayload {
  status: DockStatus;
  dock_location: { latitude: number; longitude: number; altitude: number };
  weather: {
    temperature: number;
    humidity: number;
    rainfall: number;
    wind: { speed: number; direction: number };
  };
}

export type CommandType = 'takeoff' | 'land';

export interface Command {
  deviceId: string;
  type: CommandType;
}

export interface CommandAck {
  ok: boolean;
  error?: string;
}

export interface SimControl {
  action: 'start' | 'stop' | 'reset';
  speed?: number;
}

export interface VideoControl {
  action: 'start' | 'stop';
  deviceId?: string;
}

export interface DeviceInfo {
  id: string;
  type: 'drone' | 'dock';
  name: string;
  dockId?: string;
  droneId?: string;
}

export interface DroneSnapshot {
  id: string;
  status: FlightStatus;
  latitude: number;
  longitude: number;
  height: number;
  heading: number;
  battery: number;
}

export interface SimSnapshot {
  running: boolean;
  speed: number;
  tick: number;
  drones: Record<string, DroneSnapshot>;
}

export const DEVICES_TOPIC = 'devices';

export interface AddDroneRequest {
  name?: string;
  latitude?: number;
  longitude?: number;
}

export interface PublishMessage {
  topic: string;
  payload: unknown;
}

export const CLIENT_EVENTS = {
  SUBSCRIBE: 'Subscribe',
  UNSUBSCRIBE: 'Unsubscribe',
  SUBSCRIBE_DEVICE: 'SubscribeDevice',
  UNSUBSCRIBE_DEVICE: 'UnsubscribeDevice',
  DEVICE_TELEMETRY: 'DeviceTelemetry',
  COMMAND: 'command',
} as const;

export const SIM_EVENTS = {
  PUBLISH: 'publish',
} as const;

export type FaultKind =
  | 'socket-kick'
  | 'socket-refuse'
  | 'socket-delay'
  | 'socket-drop'
  | 'sim-offline'
  | 'video-freeze'
  | 'video-stutter'
  | 'video-degrade'
  | 'video-flicker';

export const FAULT_KINDS: FaultKind[] = [
  'socket-kick',
  'socket-refuse',
  'socket-delay',
  'socket-drop',
  'sim-offline',
  'video-freeze',
  'video-stutter',
  'video-degrade',
  'video-flicker',
];

export interface FaultRequest {
  kind: FaultKind;
  /** Video faults only: one drone, or every drone when omitted. */
  deviceId?: string;
  /** How long the fault stays active. Omitted = until cleared (kick is instantaneous). */
  seconds?: number;
  /** socket-delay: milliseconds; socket-drop: percent 0..100; video-flicker: restart period in seconds. */
  value?: number;
}

export interface ActiveFault {
  kind: FaultKind;
  deviceId?: string;
  /** Epoch ms when it clears itself, or null when it stays until cleared. */
  until: number | null;
  value?: number;
}

export interface WildcardTelemetryEnvelope {
  topic: string;
  orgId: string;
  deviceId: string;
  /** Can be a standard TelemetryAttribute OR any arbitrary dynamic attribute string. */
  attribute: string;
  payload: unknown;
  serverTimestamp: number;
}

export interface CustomTelemetryRequest {
  deviceId: string;
  /** Either an existing attribute (e.g. 'battery') to merge extra fields into, or a brand-new attribute name (e.g. 'gas_sensor'). */
  attribute: string;
  fields: Record<string, unknown>;
}

export type FreshnessState = 'live' | 'delayed' | 'stale' | 'disconnected' | 'unavailable';

export const FRESHNESS_THRESHOLDS = {
  /** Transport lag (receivedAt - sourceTimestamp) above which updating data is marked Delayed. */
  TELEMETRY_DELAY_LAG_MS: 1200,
  /** Inter-arrival gap above which 1-2 Hz drone telemetry is marked Delayed (e.g. packet loss). */
  TELEMETRY_DELAY_GAP_MS: 2400,
  /** Age without update above which drone telemetry is marked Stale. */
  TELEMETRY_STALE_MS: 5000,
  /** Age without update above which drone source is considered Disconnected. */
  TELEMETRY_DISCONNECTED_MS: 12000,
  /** Video frame stall duration above which video immediately leaves Live -> Stale. */
  VIDEO_FREEZE_STALE_MS: 1800,
  /** Minimum healthy video FPS before marking stream Delayed (catches 3 fps stutter fault). */
  VIDEO_MIN_HEALTHY_FPS: 8,
  /** Minimum healthy video width before marking stream Delayed (catches 320x180 degrade fault). */
  VIDEO_MIN_HEALTHY_WIDTH: 480,
  /** Participant location update thresholds. */
  PARTICIPANT_DELAY_MS: 15000,
  PARTICIPANT_STALE_MS: 35000,
} as const;

export interface FreshnessInput {
  now: number;
  viewerConnected: boolean;
  available: boolean;
  sourceConnected?: boolean;
  lastReceivedAt: number | null;
  /** Transport lag in ms measured at receipt time (receivedAt - sourceTimestamp), clamped >= 0. */
  lastLagMs?: number;
  kind: 'telemetry' | 'video' | 'participant';
  /** Video-specific metrics measured from actual painted frames. */
  videoMetrics?: {
    whepState: 'off' | 'connecting' | 'playing' | 'reconnecting';
    lastFramePaintedAt: number | null;
    fps: number;
    width: number;
  };
}

export function evaluateFreshness(input: FreshnessInput): FreshnessState {
  if (!input.available) return 'unavailable';
  if (!input.viewerConnected) return 'disconnected';
  if (input.sourceConnected === false) return 'disconnected';

  if (input.kind === 'video') {
    const vm = input.videoMetrics;
    if (!vm || vm.whepState === 'off') return 'unavailable';
    if (vm.whepState === 'reconnecting') return 'disconnected';
    if (vm.whepState === 'connecting' && vm.lastFramePaintedAt === null) return 'delayed';
    if (vm.lastFramePaintedAt === null) return 'stale';
    const frameAge = Math.max(0, input.now - vm.lastFramePaintedAt);
    if (frameAge >= FRESHNESS_THRESHOLDS.TELEMETRY_DISCONNECTED_MS) return 'disconnected';
    if (frameAge >= FRESHNESS_THRESHOLDS.VIDEO_FREEZE_STALE_MS) return 'stale';
    if (vm.whepState === 'playing' && vm.width === 0 && vm.fps === 0 && frameAge >= 800) {
      return 'delayed';
    }
    if (
      (vm.fps > 0 && vm.fps < FRESHNESS_THRESHOLDS.VIDEO_MIN_HEALTHY_FPS) ||
      (vm.width > 0 && vm.width < FRESHNESS_THRESHOLDS.VIDEO_MIN_HEALTHY_WIDTH)
    ) {
      return 'delayed';
    }
    return 'live';
  }

  if (input.lastReceivedAt === null) return 'unavailable';
  const age = Math.max(0, input.now - input.lastReceivedAt);

  if (input.kind === 'participant') {
    if (age >= FRESHNESS_THRESHOLDS.PARTICIPANT_STALE_MS) return 'stale';
    if (age >= FRESHNESS_THRESHOLDS.PARTICIPANT_DELAY_MS) return 'delayed';
    return 'live';
  }

  // kind === 'telemetry'
  const lagMs = typeof input.lastLagMs === 'number' && Number.isFinite(input.lastLagMs) ? Math.max(0, input.lastLagMs) : 0;
  if (age >= FRESHNESS_THRESHOLDS.TELEMETRY_DISCONNECTED_MS) return 'disconnected';
  if (age >= FRESHNESS_THRESHOLDS.TELEMETRY_STALE_MS) return 'stale';
  if (age >= FRESHNESS_THRESHOLDS.TELEMETRY_DELAY_GAP_MS || lagMs >= FRESHNESS_THRESHOLDS.TELEMETRY_DELAY_LAG_MS) {
    return 'delayed';
  }
  return 'live';
}

export type IncidentStatus = 'active' | 'closed';

export type AgencyRole =
  | 'drone_ops'
  | 'fire'
  | 'police'
  | 'paramedics'
  | 'hazmat'
  | 'security'
  | 'command';

export const AGENCY_LABELS: Record<AgencyRole, string> = {
  drone_ops: 'Drone Ops',
  fire: 'Fire Dept',
  police: 'Police',
  paramedics: 'Paramedics',
  hazmat: 'Hazmat / Utility',
  security: 'Site Security',
  command: 'Command / Mgmt',
};

export type DeviceMode = 'field' | 'command';

export interface GeoPoint {
  latitude: number;
  longitude: number;
  altitude?: number;
}

export interface Participant {
  id: string;
  incidentId: string;
  name: string;
  role: AgencyRole;
  deviceMode: DeviceMode;
  isOwner: boolean;
  connected: boolean;
  joinedAt: number;
  leftAt: number | null;
  lastSeenAt: number;
  location: GeoPoint | null;
  locationUpdatedAt: number | null;
  lastMovedAt: number | null;
  stationaryAlert: boolean;
}

export type AnnotationKind =
  | 'pin'
  | 'no_go_line'
  | 'hazard_zone'
  | 'search_sector'
  | 'staging_point';

export type PinCategory = 'hazard' | 'structure' | 'person' | 'staging' | 'access' | 'general';

export type AnnotationStatus = 'active' | 'superseded' | 'resolved';

export type AnnotationGeometry =
  | { type: 'Point'; coordinates: GeoPoint }
  | { type: 'LineString'; coordinates: GeoPoint[] }
  | { type: 'Polygon'; coordinates: GeoPoint[] };

export interface SpatialAnnotation {
  id: string;
  incidentId: string;
  kind: AnnotationKind;
  category?: PinCategory;
  label: string;
  notes?: string;
  assignedTeam?: AgencyRole;
  geometry: AnnotationGeometry;
  version: number;
  supersedesId?: string;
  status: AnnotationStatus;
  createdBy: { id: string; name: string; role: AgencyRole };
  createdAt: number;
  updatedAt: number;
}

export interface ContextRef {
  annotationId?: string;
  deviceId?: string;
  coordinates?: GeoPoint;
  observationId?: string;
  droneRequestId?: string;
  label?: string;
}

export type MessageScope = 'everyone' | 'team' | 'direct';
export type MessagePriority = 'normal' | 'urgent_order';

export interface IncidentMessage {
  id: string;
  clientMsgId: string;
  incidentId: string;
  seq: number;
  scope: MessageScope;
  targetRole?: AgencyRole;
  targetParticipantId?: string;
  priority: MessagePriority;
  text: string;
  sender: { id: string; name: string; role: AgencyRole };
  createdAt: number;
  contextRef?: ContextRef;
  deliveredTo: string[];
  ackedBy: string[];
}

export interface FieldObservation {
  id: string;
  clientObsId: string;
  incidentId: string;
  caption: string;
  category: PinCategory;
  coordinates: GeoPoint;
  /** Base64 data URL (image/jpeg, image/png, or image/webp, capped <= 350 KB) captured from camera, upload, or drone frame. */
  mediaDataUrl?: string;
  sourceDeviceId?: string;
  createdBy: { id: string; name: string; role: AgencyRole };
  createdAt: number;
  annotationId?: string;
}

export type DroneRequestStatus = 'pending' | 'assigned' | 'on_target' | 'resolved';

export interface DroneViewRequest {
  id: string;
  incidentId: string;
  requester: { id: string; name: string; role: AgencyRole };
  mode: 'inspect_point' | 'watch_me';
  coordinates: GeoPoint;
  note: string;
  recommendedDroneId: string | null;
  assignedDroneId: string | null;
  status: DroneRequestStatus;
  createdAt: number;
  updatedAt: number;
}

export type AuditEventType =
  | 'incident.started'
  | 'incident.location_updated'
  | 'incident.ownership_transferred'
  | 'incident.closed'
  | 'participant.joined'
  | 'participant.left'
  | 'participant.connected'
  | 'participant.disconnected'
  | 'participant.location_updated'
  | 'participant.stationary_alert'
  | 'annotation.created'
  | 'annotation.superseded'
  | 'annotation.resolved'
  | 'observation.shared'
  | 'message.sent'
  | 'message.acknowledged'
  | 'drone_request.created'
  | 'drone_request.updated'
  | 'drone.state_changed'
  | 'drone.alert';

export interface AuditEvent {
  id: string;
  incidentId: string;
  seq: number;
  timestamp: number;
  type: AuditEventType;
  actor: { id: string; name: string; role: AgencyRole | 'system' };
  summary: string;
  contextRef?: ContextRef;
  payload: Record<string, unknown>;
}

export interface TrajectoryKeyframe {
  timestamp: number;
  drones: Record<string, { lat: number; lon: number; height: number; yaw: number; battery: number | null; status: FlightStatus | 'unknown' }>;
  participants: Record<string, { lat: number; lon: number; connected: boolean }>;
}

export interface IncidentRecord {
  id: string;
  title: string;
  summary: string;
  severity: 'moderate' | 'major' | 'critical';
  status: IncidentStatus;
  location: GeoPoint;
  assignedDroneIds: string[];
  startedAt: number;
  endedAt: number | null;
  ownerParticipantId: string;
  latestSeq: number;
}

export interface SitRepDigest {
  incident: IncidentRecord;
  generatedAt: number;
  elapsedSeconds: number;
  activeParticipantsByRole: Partial<Record<AgencyRole, number>>;
  disconnectedCount: number;
  activeUrgentOrders: IncidentMessage[];
  activeHazardsAndZones: SpatialAnnotation[];
  airborneDrones: Array<{ id: string; name: string; status: FlightStatus | 'unknown'; battery: number | null; height: number }>;
  keyMilestones: AuditEvent[];
}

export interface IncidentStateBundle {
  incident: IncidentRecord;
  selfParticipantId: string | null;
  roleMode: 'live_participant' | 'readonly_reviewer';
  participants: Participant[];
  annotations: SpatialAnnotation[];
  messages: IncidentMessage[];
  observations: FieldObservation[];
  droneRequests: DroneViewRequest[];
  recentEvents: AuditEvent[];
  devices: DeviceInfo[];
}

export interface IncidentReviewBundle {
  incident: IncidentRecord;
  participants: Participant[];
  annotations: SpatialAnnotation[];
  messages: IncidentMessage[];
  observations: FieldObservation[];
  droneRequests: DroneViewRequest[];
  timeline: AuditEvent[];
  keyframes: TrajectoryKeyframe[];
}

export const INCIDENT_SOCKET_EVENTS = {
  JOIN_ROOM: 'incident:join',
  LEAVE_ROOM: 'incident:leave',
  SYNC_SINCE: 'incident:sync_since',
  STATE_PATCH: 'incident:patch',
  AUDIT_EVENT: 'incident:event',
  CLOSED: 'incident:closed',
} as const;

export type BugId =
  | 'BUG-L1-DOUBLE-JOIN'
  | 'BUG-L1-OPTIMISTIC-ACK-LIE'
  | 'BUG-L2-MAP-DATUM-DRIFT'
  | 'BUG-L2-VIDEO-SWITCH-STUCK'
  | 'BUG-L2-FROZEN-LOOKS-LIVE'
  | 'BUG-L2-TELEM-STALE-CLOSURE'
  | 'BUG-L3-MARKER-FANOUT-DUP'
  | 'BUG-L3-RECONNECT-LOST-OUTBOX'
  | 'BUG-L3-DIRECT-MSG-LEAK'
  | 'BUG-L3-CLOSED-SOCKET-LEAK'
  | 'BUG-L3-LATE-JOIN-STALE-ZONE';

export const ALL_BUG_IDS: BugId[] = [
  'BUG-L1-DOUBLE-JOIN',
  'BUG-L1-OPTIMISTIC-ACK-LIE',
  'BUG-L2-MAP-DATUM-DRIFT',
  'BUG-L2-VIDEO-SWITCH-STUCK',
  'BUG-L2-FROZEN-LOOKS-LIVE',
  'BUG-L2-TELEM-STALE-CLOSURE',
  'BUG-L3-MARKER-FANOUT-DUP',
  'BUG-L3-RECONNECT-LOST-OUTBOX',
  'BUG-L3-DIRECT-MSG-LEAK',
  'BUG-L3-CLOSED-SOCKET-LEAK',
  'BUG-L3-LATE-JOIN-STALE-ZONE',
];

export interface BugMetadata {
  id: BugId;
  level: 1 | 2 | 3;
  category: string;
  title: string;
  description: string;
}

export const BUG_CATALOG: BugMetadata[] = [
  {
    id: 'BUG-L1-DOUBLE-JOIN',
    level: 1,
    category: 'Functional UI / End-to-end workflow',
    title: 'Missing join button flight-lock & idempotency guard',
    description: 'Rapid double-click on Join submits twice and creates duplicate responder entries in the roster.',
  },
  {
    id: 'BUG-L1-OPTIMISTIC-ACK-LIE',
    level: 1,
    category: 'Functional UI',
    title: 'False optimistic acknowledgement on urgent orders',
    description: 'Tapping Acknowledge marks the urgent order acknowledged locally without persisting to the incident server.',
  },
  {
    id: 'BUG-L2-MAP-DATUM-DRIFT',
    level: 2,
    category: 'Map and geospatial',
    title: 'Subtle ~50m latitude datum drift on rendered annotations',
    description: 'Map annotations apply a +0.00045 deg latitude offset (~50m drift, just above the 25m safety limit), shifting hazard pins to an adjacent building.',
  },
  {
    id: 'BUG-L2-VIDEO-SWITCH-STUCK',
    level: 2,
    category: 'Video and media',
    title: 'Stale WebRTC stream retained when switching selected drone',
    description: 'Switching from Drone 1 to Drone 2 updates the video header label but keeps playing the previous drone WHEP stream.',
  },
  {
    id: 'BUG-L2-FROZEN-LOOKS-LIVE',
    level: 2,
    category: 'Video and media / Freshness',
    title: 'Frozen video and dropped telemetry continue displaying Live state',
    description: 'Freshness indicators check enabled flags instead of actual frame progression and telemetry receipt age.',
  },
  {
    id: 'BUG-L2-TELEM-STALE-CLOSURE',
    level: 2,
    category: 'Telemetry',
    title: 'Cross-drone telemetry bleed & out-of-order overwrite',
    description: 'Switching drones retains previous drone telemetry values and allows delayed older packets to overwrite newer ones.',
  },
  {
    id: 'BUG-L3-MARKER-FANOUT-DUP',
    level: 3,
    category: 'Real-time and multi-user',
    title: 'Duplicate spatial marker broadcast & broken boundary superseding',
    description: 'Placing or updating a hazard boundary broadcasts duplicate entities and leaves superseded boundaries active.',
  },
  {
    id: 'BUG-L3-RECONNECT-LOST-OUTBOX',
    level: 3,
    category: 'Network and recovery',
    title: 'Offline outbox wiped on reconnect without flushing',
    description: 'Messages queued while a field responder is offline are cleared from the local outbox on reconnect without being delivered to the server.',
  },
  {
    id: 'BUG-L3-DIRECT-MSG-LEAK',
    level: 3,
    category: 'Security and permissions',
    title: 'Direct 1-to-1 message broadcast to entire incident room',
    description: 'Socket.IO room routing falls through for direct messages, leaking private commander-to-crew messages to unrelated agencies.',
  },
  {
    id: 'BUG-L3-CLOSED-SOCKET-LEAK',
    level: 3,
    category: 'Security and permissions',
    title: 'Open outsider socket keeps receiving live telemetry after incident closes',
    description: 'Closing an incident emits the closed notification to UI state but fails to evict external participant sockets from live telemetry rooms.',
  },
  {
    id: 'BUG-L3-LATE-JOIN-STALE-ZONE',
    level: 3,
    category: 'State and persistence',
    title: 'Late joiner sees superseded no-go boundary as still active',
    description: 'Initial incident hydration for late-joining responders fails to preserve superseded status on replaced hazard boundaries.',
  },
];

export const RUNTIME_FLAGS_HEADER = 'x-aegis-runtime-flags';
export const RUNTIME_FLAGS_EVENT = 'runtime:flags';

export function haversineDistanceM(a: GeoPoint, b: GeoPoint): number {
  const R = 6371000;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.latitude - a.latitude);
  const dLon = toRad(b.longitude - a.longitude);
  const lat1 = toRad(a.latitude);
  const lat2 = toRad(b.latitude);
  const sinDLat = Math.sin(dLat / 2);
  const sinDLon = Math.sin(dLon / 2);
  const h = sinDLat * sinDLat + Math.cos(lat1) * Math.cos(lat2) * sinDLon * sinDLon;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}
