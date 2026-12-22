import { useEffect, useRef, useState } from 'react';
import * as Cesium from 'cesium';
import 'cesium/Build/Cesium/Widgets/widgets.css';
import {
  AGENCY_LABELS,
  evaluateFreshness,
  type AgencyRole,
  type DeviceInfo,
  type GeoPoint,
  type Participant,
  type SpatialAnnotation,
  type TrajectoryKeyframe,
} from '@cockpit/protocol';
import { config, type MapTerrain, type MapTiles } from '../config';
import { socketClient } from '../socket/socket-client';
import { useIncidentStore } from '../store/incident.store';
import { useTelemetryStore, type TelemetryState } from '../store/telemetry.store';
import { TESTIDS } from '../testids';
import { computeFovWedge, polygonCentroid } from '../utils/geo';

const HOME_FLY_HEIGHT_M = 1500;
const PAN_MIN_HEIGHT_M = 400;

/* Cockpit palette (libs/shared/configs/colors.ts) */
const COLOR_TRACK = Cesium.Color.fromCssColorString('#6D8AD3');
const COLOR_FOV = Cesium.Color.fromCssColorString('#92a7de');
const COLOR_HAZARD = Cesium.Color.fromCssColorString('#f8473a');
const COLOR_SECTOR = Cesium.Color.fromCssColorString('#eab308');
const COLOR_STAGING = Cesium.Color.fromCssColorString('#2bb673');

const AGENCY_HEX: Record<AgencyRole, string> = {
  drone_ops: '#6d8ad3',
  fire: '#e5534b',
  police: '#4c8bf5',
  paramedics: '#2bb673',
  hazmat: '#eab308',
  security: '#a3a8b8',
  command: '#cbd5e1',
};

const AGENCY_CODE: Record<AgencyRole, string> = {
  drone_ops: 'OP',
  fire: 'FD',
  police: 'PD',
  paramedics: 'EM',
  hazmat: 'HZ',
  security: 'SC',
  command: 'CM',
};

/* Cockpit map assets (apps/cockpit/public/assets), copied into public/assets. */
const DOCK_ICON = {
  onlineSelected: '/assets/docks/online-selected-dock.svg',
  onlineUnselected: '/assets/docks/online-unselected-dock.svg',
  offlineSelected: '/assets/docks/offline-selected-dock.svg',
  offlineUnselected: '/assets/docks/offline-unselected-dock.svg',
};
const DRONE_MODEL = { selected: '/assets/models/drone-model.glb', unselected: '/assets/models/unSelected-drone.glb' };
const DRONE_MODEL_STYLE = { minimumPixelSize: 86, maximumScale: 300, scale: 1.0 };
const DOCK_SCALE_BY_DISTANCE = new Cesium.NearFarScalar(500, 0.9, 8000, 0.4);
const STALE_AFTER_MS = 5000;
const HEIGHT_LINE_MATERIAL = new Cesium.PolylineDashMaterialProperty({
  color: Cesium.Color.WHITE.withAlpha(0.8),
  gapColor: Cesium.Color.TRANSPARENT,
  dashLength: 10,
});
const MIN_HEIGHT_LINE_M = 0.5;
const PITCH_2D = -Cesium.Math.PI_OVER_TWO;
const PITCH_3D = Cesium.Math.toRadians(-45);
export type MapView = '2d' | '3d';

export interface AegisMapProbe {
  isSettled(): boolean;
  listEntities(): Array<{
    id: string;
    shown: boolean;
    labelText: string | null;
    cartographic: { latitude: number; longitude: number; height: number } | null;
    canvasXY: { x: number; y: number } | null;
  }>;
  projectDegreesToCanvas(lat: number, lon: number, height?: number): { x: number; y: number } | null;
  cameraState(): { lat: number; lon: number; height: number; headingDeg: number; pitchDeg: number };
}

declare global {
  interface Window {
    __aegisMapProbe?: AegisMapProbe;
  }
}

export interface CesiumMapProps {
  onMapClick?: (pt: GeoPoint) => void;
  showIncidentLayers?: boolean;
  overrideKeyframe?: TrajectoryKeyframe | null;
  overrideAnnotations?: SpatialAnnotation[];
  overrideParticipants?: Participant[];
  overrideDroneTracks?: Record<string, Array<{ latitude: number; longitude: number; height: number }>>;
  focusLocation?: { lat: number; lon: number; seq: number } | null;
}

const PIN_CATEGORY_COLOR: Record<string, string> = {
  hazard: '#f8473a',
  person: '#f59e0b',
  structure: '#38bdf8',
  access: '#22c55e',
  staging: '#22c55e',
  staging_point: '#22c55e',
  general: '#e5e7eb',
};

const iconCache = new Map<string, HTMLCanvasElement | string>();

function participantIconUri(role: AgencyRole, offline: boolean, stationary: boolean): HTMLCanvasElement | string {
  const key = `p:${role}:${offline ? 1 : 0}:${stationary ? 1 : 0}`;
  const cached = iconCache.get(key);
  if (cached) return cached;
  const fill = offline ? '#52525b' : AGENCY_HEX[role];
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = 80;
    canvas.height = 80;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.scale(2, 2);
      if (stationary) {
        ctx.beginPath();
        ctx.arc(20, 20, 18, 0, Math.PI * 2);
        ctx.strokeStyle = '#fdb022';
        ctx.lineWidth = 2.5;
        ctx.stroke();
      }
      ctx.beginPath();
      ctx.arc(20, 20, 13, 0, Math.PI * 2);
      ctx.fillStyle = fill;
      ctx.fill();
      ctx.strokeStyle = '#111113';
      ctx.lineWidth = 2;
      if (offline) ctx.setLineDash([3, 2]);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = '#ffffff';
      ctx.font = '700 10px Inter, system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(AGENCY_CODE[role], 20, 20.5);
      iconCache.set(key, canvas);
      return canvas;
    }
  }
  const ring = stationary ? '<circle cx="20" cy="20" r="18" fill="none" stroke="#fdb022" stroke-width="2.5"/>' : '';
  const dash = offline ? 'stroke-dasharray="3 2"' : '';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40" viewBox="0 0 40 40">
    ${ring}
    <circle cx="20" cy="20" r="13" fill="${fill}" stroke="#111113" stroke-width="2" ${dash}/>
    <text x="20" y="24" text-anchor="middle" fill="#ffffff" font-family="Inter,system-ui,sans-serif" font-size="10" font-weight="700">${AGENCY_CODE[role]}</text>
  </svg>`;
  const uri = `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
  iconCache.set(key, uri);
  return uri;
}

function pinIconUri(color: string): HTMLCanvasElement | string {
  const key = `pin:${color}`;
  const cached = iconCache.get(key);
  if (cached) return cached;
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = 64;
    canvas.height = 80;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.scale(2, 2);
      ctx.beginPath();
      ctx.moveTo(16, 2);
      ctx.bezierCurveTo(8.8, 2, 3, 7.8, 3, 15);
      ctx.bezierCurveTo(3, 24.5, 16, 38, 16, 38);
      ctx.bezierCurveTo(16, 38, 29, 24.5, 29, 15);
      ctx.bezierCurveTo(29, 7.8, 23.2, 2, 16, 2);
      ctx.closePath();
      ctx.fillStyle = color;
      ctx.fill();
      ctx.strokeStyle = '#111113';
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(16, 15, 5, 0, Math.PI * 2);
      ctx.fillStyle = '#111113';
      ctx.fill();
      iconCache.set(key, canvas);
      return canvas;
    }
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="40" viewBox="0 0 32 40">
    <path d="M16 2C8.8 2 3 7.8 3 15c0 9.5 13 23 13 23s13-13.5 13-23C29 7.8 23.2 2 16 2z" fill="${color}" stroke="#111113" stroke-width="2"/>
    <circle cx="16" cy="15" r="5" fill="#111113"/>
  </svg>`;
  const uri = `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
  iconCache.set(key, uri);
  return uri;
}

function setBillboardImageIfChanged(
  billboard: Cesium.BillboardGraphics,
  nextImage: HTMLCanvasElement | string,
): void {
  const current = billboard.image?.getValue(Cesium.JulianDate.now());
  if (current !== nextImage) {
    billboard.image = new Cesium.ConstantProperty(nextImage);
  }
}

function dockIcon(online: boolean, selected: boolean): HTMLCanvasElement | string {
  const key = `dock:${online ? 1 : 0}:${selected ? 1 : 0}`;
  const cached = iconCache.get(key);
  if (cached) return cached;
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = 88;
    canvas.height = 88;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.scale(2, 2);
      const accent = online ? '#01A299' : '#71717A';
      const bg = selected ? '#1A2438' : '#E6E6E6';
      const stroke = selected ? '#6D8AD3' : accent;
      ctx.beginPath();
      ctx.arc(22, 22, 19.25, 0, Math.PI * 2);
      ctx.fillStyle = bg;
      ctx.fill();
      ctx.strokeStyle = stroke;
      ctx.lineWidth = selected ? 2.5 : 1.5;
      ctx.stroke();
      // Isometric dock base cube
      ctx.fillStyle = accent;
      ctx.beginPath();
      ctx.moveTo(22, 11);
      ctx.lineTo(32, 16);
      ctx.lineTo(22, 21);
      ctx.lineTo(12, 16);
      ctx.closePath();
      ctx.fill();
      ctx.globalAlpha = 0.85;
      ctx.beginPath();
      ctx.moveTo(12, 18);
      ctx.lineTo(21, 22.5);
      ctx.lineTo(21, 32.5);
      ctx.lineTo(12, 28);
      ctx.closePath();
      ctx.fill();
      ctx.globalAlpha = 0.65;
      ctx.beginPath();
      ctx.moveTo(32, 18);
      ctx.lineTo(23, 22.5);
      ctx.lineTo(23, 32.5);
      ctx.lineTo(32, 28);
      ctx.closePath();
      ctx.fill();
      ctx.globalAlpha = 1;
      iconCache.set(key, canvas);
      return canvas;
    }
  }
  if (online) return selected ? DOCK_ICON.onlineSelected : DOCK_ICON.onlineUnselected;
  return selected ? DOCK_ICON.offlineSelected : DOCK_ICON.offlineUnselected;
}

function droneOrientation(lon: number, lat: number, alt: number, headingDeg: number): Cesium.Quaternion {
  const position = Cesium.Cartesian3.fromDegrees(lon, lat, alt);
  const hpr = new Cesium.HeadingPitchRoll(Cesium.Math.toRadians(headingDeg), 0, 0);
  return Cesium.Transforms.headingPitchRollQuaternion(position, hpr);
}

function createImageryProvider(kind: MapTiles): Cesium.UrlTemplateImageryProvider {
  if (kind === 'osm') {
    return new Cesium.UrlTemplateImageryProvider({
      url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
      credit: '(c) OpenStreetMap contributors',
    });
  }
  return new Cesium.UrlTemplateImageryProvider({
    url: 'https://mt{s}.google.com/vt/lyrs=y&x={x}&y={y}&z={z}',
    subdomains: ['0', '1', '2', '3'],
    credit: 'Google',
  });
}

async function applyTerrain(viewer: Cesium.Viewer, kind: MapTerrain, onTerrainReady?: () => void): Promise<void> {
  if (kind !== 'world' || !config.ionToken) return;
  try {
    Cesium.Ion.defaultAccessToken = config.ionToken;
    const terrain = await Cesium.createWorldTerrainAsync();
    if (viewer.isDestroyed()) return;
    viewer.scene.terrainProvider = terrain;
    viewer.scene.globe.depthTestAgainstTerrain = true;
    onTerrainReady?.();
    viewer.scene.requestRender();
  } catch (e) {
    console.warn('[map] Cesium World Terrain unavailable, using flat terrain', e);
  }
}

function groundHeight(viewer: Cesium.Viewer, cache: Map<string, number>, key: string, lon: number, lat: number): number {
  const h = viewer.scene.globe.getHeight(Cesium.Cartographic.fromDegrees(lon, lat));
  if (h !== undefined && Number.isFinite(h)) cache.set(key, h);
  return cache.get(key) ?? 0;
}

function viewerOptions(): Cesium.Viewer.ConstructorOptions {
  return {
    animation: false,
    timeline: false,
    homeButton: false,
    infoBox: false,
    sceneModePicker: false,
    navigationHelpButton: false,
    fullscreenButton: false,
    shouldAnimate: false,
    sceneMode: Cesium.SceneMode.SCENE3D,
    selectionIndicator: false,
    useBrowserRecommendedResolution: true,
    baseLayerPicker: false,
    requestRenderMode: true,
    maximumRenderTimeChange: Infinity,
    scene3DOnly: true,
    showRenderLoopErrors: false,
    targetFrameRate: 30,
    geocoder: false,
    orderIndependentTranslucency: false,
    msaaSamples: 1,
    skyAtmosphere: false,
    skyBox: false,
    shadows: false,
    contextOptions: {
      allowTextureFilterAnisotropic: false,
      webgl: { powerPreference: 'high-performance', alpha: false, failIfMajorPerformanceCaveat: false },
    },
    baseLayer: new Cesium.ImageryLayer(createImageryProvider(config.mapTiles)),
  };
}

function tuneScene(viewer: Cesium.Viewer): void {
  const { scene } = viewer;
  scene.terrainProvider = new Cesium.EllipsoidTerrainProvider();
  scene.globe.tileCacheSize = 1000;
  scene.globe.maximumScreenSpaceError = 2;
  scene.highDynamicRange = false;
  scene.fog.enabled = false;
  scene.globe.enableLighting = false;
  scene.globe.showGroundAtmosphere = false;
  if (scene.sun) scene.sun.show = false;
  if (scene.moon) scene.moon.show = false;
  const ctrl = scene.screenSpaceCameraController;
  ctrl.minimumZoomDistance = 20;
  ctrl.maximumZoomDistance = 50000;
  ctrl.enableLook = false;
}

const trackId = (id: string) => `track:${id}`;
const heightLineId = (id: string) => `hline:${id}`;
const heightLabelId = (id: string) => `hlabel:${id}`;
const fovId = (id: string) => `fov:${id}`;
const fovBorderId = (id: string) => `fovb:${id}`;
const DERIVED_PREFIXES = ['track:', 'hline:', 'hlabel:', 'fov:', 'fovb:'];

function ownerId(entityId: string): string {
  const prefix = DERIVED_PREFIXES.find((p) => entityId.startsWith(p));
  return prefix ? entityId.slice(prefix.length) : entityId;
}

function formatHeight(m: number): string {
  return `${Math.round(m)} m`;
}

function syncHeightReference(
  viewer: Cesium.Viewer,
  deviceId: string,
  lon: number,
  lat: number,
  topH: number,
  groundH: number,
  labelText: string,
): void {
  const line = viewer.entities.getOrCreateEntity(heightLineId(deviceId));
  if (!line.polyline) {
    line.polyline = new Cesium.PolylineGraphics({ width: 1.5, material: HEIGHT_LINE_MATERIAL, arcType: Cesium.ArcType.NONE });
  }
  line.polyline.positions = new Cesium.ConstantProperty(Cesium.Cartesian3.fromDegreesArrayHeights([lon, lat, topH, lon, lat, groundH]));
  line.show = topH - groundH > MIN_HEIGHT_LINE_M;

  const label = viewer.entities.getOrCreateEntity(heightLabelId(deviceId));
  if (!label.label) {
    label.label = new Cesium.LabelGraphics({
      font: '12px Inter, sans-serif',
      fillColor: Cesium.Color.WHITE,
      showBackground: true,
      backgroundColor: Cesium.Color.fromCssColorString('#1e1e20').withAlpha(0.8),
      backgroundPadding: new Cesium.Cartesian2(6, 3),
      horizontalOrigin: Cesium.HorizontalOrigin.LEFT,
      verticalOrigin: Cesium.VerticalOrigin.CENTER,
      pixelOffset: new Cesium.Cartesian2(30, 0),
      disableDepthTestDistance: Number.POSITIVE_INFINITY,
    });
  }
  label.position = new Cesium.ConstantPositionProperty(Cesium.Cartesian3.fromDegrees(lon, lat, topH));
  label.label.text = new Cesium.ConstantProperty(labelText);
}

function syncFovWedge(viewer: Cesium.Viewer, droneId: string, lat: number, lon: number, height: number, yaw: number): void {
  const polyEntity = viewer.entities.getOrCreateEntity(fovId(droneId));
  const borderEntity = viewer.entities.getOrCreateEntity(fovBorderId(droneId));
  if (height <= 2) {
    polyEntity.show = false;
    borderEntity.show = false;
    return;
  }
  const rangeM = Math.min(220, height * 3.5);
  const wedge = computeFovWedge(lat, lon, yaw, rangeM, 28);
  const degrees = wedge.flatMap((pt) => [pt.longitude, pt.latitude]);
  const positions = Cesium.Cartesian3.fromDegreesArray(degrees);

  if (!polyEntity.polygon) {
    polyEntity.polygon = new Cesium.PolygonGraphics({
      material: COLOR_FOV.withAlpha(0.16),
      classificationType: Cesium.ClassificationType.BOTH,
    });
  }
  polyEntity.polygon.hierarchy = new Cesium.ConstantProperty(new Cesium.PolygonHierarchy(positions));
  polyEntity.show = true;

  if (!borderEntity.polyline) {
    borderEntity.polyline = new Cesium.PolylineGraphics({
      width: 1.5,
      clampToGround: true,
      material: COLOR_FOV.withAlpha(0.55),
    });
  }
  borderEntity.polyline.positions = new Cesium.ConstantProperty([...positions, positions[0]]);
  borderEntity.show = true;
}

function panToDevice(viewer: Cesium.Viewer, state: TelemetryState, lastSeq: { current: number }, ground: Map<string, number>): void {
  const req = state.panRequest;
  if (!req || req.seq === lastSeq.current) return;
  lastSeq.current = req.seq;
  const dd = state.data[req.deviceId];
  const pos = dd?.global_position?.position;
  const dock = dd?.dock?.dock_location;
  const target = pos
    ? { lon: pos.longitude, lat: pos.latitude }
    : dock
      ? { lon: dock.longitude, lat: dock.latitude }
      : null;
  if (!target) return;
  const groundH = groundHeight(viewer, ground, `pan:${req.deviceId}`, target.lon, target.lat);
  const height = Math.max(viewer.camera.positionCartographic.height, groundH + PAN_MIN_HEIGHT_M);
  viewer.camera.flyTo({
    destination: Cesium.Cartesian3.fromDegrees(target.lon, target.lat, height),
    orientation: { heading: 0, pitch: -Cesium.Math.PI_OVER_TWO, roll: 0 },
    duration: 0.8,
  });
}

function syncEntities(
  viewer: Cesium.Viewer,
  state: TelemetryState,
  flownHome: { current: boolean },
  ground: Map<string, number>,
  viewerConnected: boolean,
  overrideKeyframe?: TrajectoryKeyframe | null,
  overrideDroneTracks?: Record<string, Array<{ latitude: number; longitude: number; height: number }>>,
): void {
  const byId = new Map<string, DeviceInfo>(state.devices.map((d) => [d.id, d]));
  const keepIds = new Set<string>();
  const now = Date.now();
  const runtimeFlags = useIncidentStore.getState().__runtimeFlags;
  const bypassHonesty = runtimeFlags.has('BUG-L2-FROZEN-LOOKS-LIVE');

  if (overrideKeyframe) {
    for (const [dId, snap] of Object.entries(overrideKeyframe.drones)) {
      keepIds.add(dId);
      const groundH = groundHeight(viewer, ground, `replay:${dId}`, snap.lon, snap.lat);
      const droneH = groundH + snap.height;
      const entity = viewer.entities.getOrCreateEntity(dId);
      entity.position = new Cesium.ConstantPositionProperty(Cesium.Cartesian3.fromDegrees(snap.lon, snap.lat, droneH));
      entity.orientation = new Cesium.ConstantProperty(droneOrientation(snap.lon, snap.lat, droneH, snap.yaw));
      syncHeightReference(viewer, dId, snap.lon, snap.lat, droneH, groundH, formatHeight(snap.height));
      syncFovWedge(viewer, dId, snap.lat, snap.lon, snap.height, snap.yaw);
      if (!entity.model) {
        entity.model = new Cesium.ModelGraphics({
          uri: DRONE_MODEL.selected,
          scale: DRONE_MODEL_STYLE.scale,
          minimumPixelSize: DRONE_MODEL_STYLE.minimumPixelSize,
          maximumScale: DRONE_MODEL_STYLE.maximumScale,
          heightReference: Cesium.HeightReference.NONE,
        });
        entity.label = new Cesium.LabelGraphics({
          font: '13px Inter, sans-serif',
          fillColor: Cesium.Color.WHITE,
          outlineColor: Cesium.Color.BLACK,
          outlineWidth: 2,
          style: Cesium.LabelStyle.FILL_AND_OUTLINE,
          verticalOrigin: Cesium.VerticalOrigin.TOP,
          pixelOffset: new Cesium.Cartesian2(0, 28),
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        });
      }
      entity.label!.text = new Cesium.ConstantProperty(`${dId} ${snap.status}`);

      const replayTrack = overrideDroneTracks?.[dId];
      if (replayTrack && replayTrack.length >= 2) {
        const line = viewer.entities.getOrCreateEntity(trackId(dId));
        const positions = Cesium.Cartesian3.fromDegreesArrayHeights(
          replayTrack.flatMap((pt) => [pt.longitude, pt.latitude, groundH + pt.height]),
        );
        if (!line.polyline) {
          line.polyline = new Cesium.PolylineGraphics({ width: 2, material: COLOR_TRACK });
        }
        line.polyline.positions = new Cesium.ConstantProperty(positions);
      } else {
        viewer.entities.removeById(trackId(dId));
      }

      if (!flownHome.current) {
        flownHome.current = true;
        viewer.camera.flyTo({
          destination: Cesium.Cartesian3.fromDegrees(snap.lon, snap.lat, groundH + HOME_FLY_HEIGHT_M),
          duration: 0.8,
        });
      }
    }
  } else {
    for (const device of state.devices) {
      const dd = state.data[device.id];

      if (device.type === 'dock') {
        const loc = dd?.dock?.dock_location;
        if (!loc) continue;
        keepIds.add(device.id);
        const entity = viewer.entities.getOrCreateEntity(device.id);
        const dockGround = groundHeight(viewer, ground, device.id, loc.longitude, loc.latitude);
        entity.position = new Cesium.ConstantPositionProperty(
          Cesium.Cartesian3.fromDegrees(loc.longitude, loc.latitude, dockGround),
        );
        syncHeightReference(viewer, device.id, loc.longitude, loc.latitude, dockGround, dockGround, `${formatHeight(loc.altitude)} ASL`);
        const online = Date.now() - (dd?.heartbeat?.device_heartbeat_timestamp ?? 0) < STALE_AFTER_MS;
        const dockSelected = byId.get(device.droneId ?? '')?.id === state.selectedDeviceId;
        if (!entity.billboard) {
          entity.billboard = new Cesium.BillboardGraphics({
            width: 44,
            height: 44,
            verticalOrigin: Cesium.VerticalOrigin.CENTER,
            scaleByDistance: DOCK_SCALE_BY_DISTANCE,
            disableDepthTestDistance: Number.POSITIVE_INFINITY,
          });
          entity.label = new Cesium.LabelGraphics({
            text: device.name,
            font: '13px Inter, sans-serif',
            fillColor: Cesium.Color.WHITE,
            outlineColor: Cesium.Color.BLACK,
            outlineWidth: 2,
            style: Cesium.LabelStyle.FILL_AND_OUTLINE,
            verticalOrigin: Cesium.VerticalOrigin.TOP,
            pixelOffset: new Cesium.Cartesian2(0, 24),
            disableDepthTestDistance: Number.POSITIVE_INFINITY,
          });
        }
        setBillboardImageIfChanged(entity.billboard!, dockIcon(online, dockSelected));
        if (!flownHome.current) {
          flownHome.current = true;
          viewer.camera.flyTo({
            destination: Cesium.Cartesian3.fromDegrees(loc.longitude, loc.latitude, dockGround + HOME_FLY_HEIGHT_M),
            duration: 1.5,
          });
        }
        continue;
      }

      const pos = dd?.global_position?.position;
      if (!pos) continue;
      keepIds.add(device.id);
      const selected = state.selectedDeviceId === device.id;
      const status = dd?.flight_status?.flight_status ?? '';
      const heading = dd?.attitude?.yaw ?? 0;
      const home = dd?.global_position?.home_position;
      const homeGround = home ? groundHeight(viewer, ground, `home:${device.id}`, home.longitude, home.latitude) : 0;
      const offset = homeGround - (pos.elevation - pos.height);
      const droneH = pos.elevation + offset;
      const groundBelow = groundHeight(viewer, ground, `below:${device.id}`, pos.longitude, pos.latitude);
      const entity = viewer.entities.getOrCreateEntity(device.id);
      entity.position = new Cesium.ConstantPositionProperty(Cesium.Cartesian3.fromDegrees(pos.longitude, pos.latitude, droneH));
      entity.orientation = new Cesium.ConstantProperty(droneOrientation(pos.longitude, pos.latitude, droneH, heading));
      syncHeightReference(viewer, device.id, pos.longitude, pos.latitude, droneH, groundBelow, formatHeight(pos.height));
      syncFovWedge(viewer, device.id, pos.latitude, pos.longitude, pos.height, heading);

      const posMeta = state.meta[device.id]?.global_position;
      const freshness = bypassHonesty
        ? 'live'
        : evaluateFreshness({
            now,
            viewerConnected,
            available: true,
            lastReceivedAt: posMeta?.receivedAt ?? null,
            lastLagMs: posMeta?.lagMs,
            kind: 'telemetry',
          });
      const isDegraded = freshness === 'stale' || freshness === 'disconnected';
      const suffix = freshness === 'disconnected' ? ' [OFFLINE]' : freshness === 'stale' ? ' [STALE]' : '';

      if (!entity.model) {
        entity.model = new Cesium.ModelGraphics({
          scale: DRONE_MODEL_STYLE.scale,
          minimumPixelSize: DRONE_MODEL_STYLE.minimumPixelSize,
          maximumScale: DRONE_MODEL_STYLE.maximumScale,
          heightReference: Cesium.HeightReference.NONE,
        });
        entity.label = new Cesium.LabelGraphics({
          font: '13px Inter, sans-serif',
          fillColor: Cesium.Color.WHITE,
          outlineColor: Cesium.Color.BLACK,
          outlineWidth: 2,
          style: Cesium.LabelStyle.FILL_AND_OUTLINE,
          verticalOrigin: Cesium.VerticalOrigin.TOP,
          pixelOffset: new Cesium.Cartesian2(0, 28),
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        });
      }
      const nextModelUri = selected ? DRONE_MODEL.selected : DRONE_MODEL.unselected;
      if (entity.model!.uri?.getValue(Cesium.JulianDate.now()) !== nextModelUri) {
        entity.model!.uri = new Cesium.ConstantProperty(nextModelUri);
      }
      entity.model!.color = new Cesium.ConstantProperty(
        isDegraded ? Cesium.Color.GRAY.withAlpha(0.65) : Cesium.Color.WHITE,
      );
      entity.label!.text = new Cesium.ConstantProperty(`${device.name} ${status}${suffix}`.trim());

      const track = state.track[device.id];
      if (track && track.length >= 2) {
        const line = viewer.entities.getOrCreateEntity(trackId(device.id));
        const positions = Cesium.Cartesian3.fromDegreesArrayHeights(track.flatMap(([lon, lat, asl]) => [lon, lat, asl + offset]));
        if (!line.polyline) {
          line.polyline = new Cesium.PolylineGraphics({ width: 2, material: COLOR_TRACK });
        }
        line.polyline.positions = new Cesium.ConstantProperty(positions);
      }
    }
  }

  for (const entity of viewer.entities.values.slice()) {
    const id = String(entity.id);
    if (
      id.startsWith('participant:') ||
      id.startsWith('ann:') ||
      id.startsWith('annb:') ||
      id.startsWith('annl:') ||
      id.startsWith('draft:')
    ) {
      continue;
    }
    if (!keepIds.has(ownerId(id))) viewer.entities.remove(entity);
  }

  viewer.scene.requestRender();
}

function syncIncidentEntities(
  viewer: Cesium.Viewer,
  ground: Map<string, number>,
  participants: Participant[],
  annotations: SpatialAnnotation[],
  bugFlags: Set<string>,
  overrideKeyframe?: TrajectoryKeyframe | null,
  draftPoints?: GeoPoint[],
  draftMode?: string,
): void {
  const validIds = new Set<string>();
  const datumDriftBug = bugFlags.has('BUG-L2-MAP-DATUM-DRIFT');
  // Realistic ~50m latitude datum drift (+0.00045 deg lat ≈ 50m, just 2x above the 25m safety threshold).
  const mapCoord = (pt: GeoPoint) =>
    datumDriftBug ? { latitude: pt.latitude + 0.00045, longitude: pt.longitude } : pt;
  const scrubTime = overrideKeyframe?.timestamp ?? null;

  // Participant markers
  for (const p of participants) {
    if (scrubTime !== null) {
      if (p.joinedAt > scrubTime || (p.leftAt !== null && p.leftAt < scrubTime)) continue;
    } else if (p.leftAt !== null) {
      continue;
    }
    const kfLoc = overrideKeyframe?.participants[p.id];
    const loc = kfLoc ? { latitude: kfLoc.lat, longitude: kfLoc.lon } : p.location;
    if (!loc) continue;
    const connected = kfLoc ? kfLoc.connected : p.connected;
    const eid = `participant:${p.id}`;
    validIds.add(eid);
    const entity = viewer.entities.getOrCreateEntity(eid);
    const groundH = groundHeight(viewer, ground, `p:${p.id}`, loc.longitude, loc.latitude);
    entity.position = new Cesium.ConstantPositionProperty(Cesium.Cartesian3.fromDegrees(loc.longitude, loc.latitude, groundH + 2));
    if (!entity.billboard) {
      entity.billboard = new Cesium.BillboardGraphics({
        width: 32,
        height: 32,
        verticalOrigin: Cesium.VerticalOrigin.CENTER,
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
      });
      entity.label = new Cesium.LabelGraphics({
        font: '12px Inter, sans-serif',
        fillColor: Cesium.Color.WHITE,
        showBackground: true,
        backgroundColor: Cesium.Color.fromCssColorString('#1e1e20').withAlpha(0.85),
        backgroundPadding: new Cesium.Cartesian2(5, 2),
        verticalOrigin: Cesium.VerticalOrigin.TOP,
        pixelOffset: new Cesium.Cartesian2(0, 20),
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
      });
    }
    setBillboardImageIfChanged(entity.billboard, participantIconUri(p.role, !connected, p.stationaryAlert));
    entity.label!.text = new Cesium.ConstantProperty(`${p.name} · ${AGENCY_LABELS[p.role]}`);
  }

  // Spatial annotations
  for (const ann of annotations) {
    if (ann.status !== 'active') continue;
    const versionSuffix = ann.version > 1 ? ` (v${ann.version})` : '';
    const teamSuffix = ann.assignedTeam ? ` · ${AGENCY_LABELS[ann.assignedTeam]}` : '';

    if (ann.geometry.type === 'Point') {
      const pt = mapCoord(ann.geometry.coordinates);
      const eid = `ann:${ann.id}`;
      validIds.add(eid);
      const entity = viewer.entities.getOrCreateEntity(eid);
      const groundH = groundHeight(viewer, ground, `ann:${ann.id}`, pt.longitude, pt.latitude);
      entity.position = new Cesium.ConstantPositionProperty(Cesium.Cartesian3.fromDegrees(pt.longitude, pt.latitude, groundH + 2));
      const color =
        ann.kind === 'staging_point'
          ? '#22c55e'
          : (ann.category && PIN_CATEGORY_COLOR[ann.category]) || '#f8473a';
      if (!entity.billboard) {
        entity.billboard = new Cesium.BillboardGraphics({
          width: 26,
          height: 32,
          verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        });
        entity.label = new Cesium.LabelGraphics({
          font: '12px Inter, sans-serif',
          fillColor: Cesium.Color.WHITE,
          showBackground: true,
          backgroundColor: Cesium.Color.fromCssColorString('#1e1e20').withAlpha(0.85),
          backgroundPadding: new Cesium.Cartesian2(5, 2),
          verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
          pixelOffset: new Cesium.Cartesian2(0, -34),
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        });
      }
      setBillboardImageIfChanged(entity.billboard, pinIconUri(color));
      entity.label!.text = new Cesium.ConstantProperty(`${ann.label}${versionSuffix}`);
    } else if (ann.geometry.type === 'LineString' && ann.geometry.coordinates.length >= 2) {
      const pts = ann.geometry.coordinates.map(mapCoord);
      const eid = `ann:${ann.id}`;
      validIds.add(eid);
      const entity = viewer.entities.getOrCreateEntity(eid);
      const positions = Cesium.Cartesian3.fromDegreesArray(pts.flatMap((c) => [c.longitude, c.latitude]));
      if (!entity.polyline) {
        entity.polyline = new Cesium.PolylineGraphics({
          width: 3.5,
          clampToGround: true,
          material: COLOR_HAZARD,
        });
      }
      entity.polyline.positions = new Cesium.ConstantProperty(positions);

      const mid = polygonCentroid(pts);
      const groundH = groundHeight(viewer, ground, `annl:${ann.id}`, mid.longitude, mid.latitude);
      const lid = `annl:${ann.id}`;
      validIds.add(lid);
      const labelEnt = viewer.entities.getOrCreateEntity(lid);
      labelEnt.position = new Cesium.ConstantPositionProperty(Cesium.Cartesian3.fromDegrees(mid.longitude, mid.latitude, groundH + 4));
      if (!labelEnt.label) {
        labelEnt.label = new Cesium.LabelGraphics({
          font: '12px Inter, sans-serif',
          fillColor: Cesium.Color.WHITE,
          showBackground: true,
          backgroundColor: Cesium.Color.fromCssColorString('#3b1214').withAlpha(0.9),
          backgroundPadding: new Cesium.Cartesian2(6, 3),
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        });
      }
      labelEnt.label.text = new Cesium.ConstantProperty(`${ann.label}${versionSuffix}`);
    } else if (ann.geometry.type === 'Polygon' && ann.geometry.coordinates.length >= 3) {
      const pts = ann.geometry.coordinates.map(mapCoord);
      const color = ann.kind === 'search_sector' ? COLOR_SECTOR : ann.kind === 'staging_point' ? COLOR_STAGING : COLOR_HAZARD;
      const eid = `ann:${ann.id}`;
      const bid = `annb:${ann.id}`;
      const lid = `annl:${ann.id}`;
      validIds.add(eid);
      validIds.add(bid);
      validIds.add(lid);

      const positions = Cesium.Cartesian3.fromDegreesArray(pts.flatMap((c) => [c.longitude, c.latitude]));
      const polyEnt = viewer.entities.getOrCreateEntity(eid);
      if (!polyEnt.polygon) {
        polyEnt.polygon = new Cesium.PolygonGraphics({
          material: color.withAlpha(ann.kind === 'search_sector' ? 0.16 : 0.18),
          classificationType: Cesium.ClassificationType.BOTH,
        });
      }
      polyEnt.polygon.hierarchy = new Cesium.ConstantProperty(new Cesium.PolygonHierarchy(positions));

      const borderEnt = viewer.entities.getOrCreateEntity(bid);
      if (!borderEnt.polyline) {
        borderEnt.polyline = new Cesium.PolylineGraphics({
          width: 2.5,
          clampToGround: true,
          material: color,
        });
      }
      borderEnt.polyline.positions = new Cesium.ConstantProperty([...positions, positions[0]]);

      const mid = polygonCentroid(pts);
      const groundH = groundHeight(viewer, ground, `annl:${ann.id}`, mid.longitude, mid.latitude);
      const labelEnt = viewer.entities.getOrCreateEntity(lid);
      labelEnt.position = new Cesium.ConstantPositionProperty(Cesium.Cartesian3.fromDegrees(mid.longitude, mid.latitude, groundH + 4));
      if (!labelEnt.label) {
        labelEnt.label = new Cesium.LabelGraphics({
          font: '12px Inter, sans-serif',
          fillColor: Cesium.Color.WHITE,
          showBackground: true,
          backgroundColor: Cesium.Color.fromCssColorString('#1e1e20').withAlpha(0.88),
          backgroundPadding: new Cesium.Cartesian2(6, 3),
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        });
      }
      labelEnt.label.text = new Cesium.ConstantProperty(`${ann.label}${versionSuffix}${teamSuffix}`);
    }
  }

  // Live draft geometry preview while user places vertices
  if (draftPoints && draftPoints.length > 0 && draftMode && draftMode !== 'select') {
    const draftColor =
      draftMode === 'search_sector' ? COLOR_SECTOR : draftMode === 'staging_point' ? COLOR_STAGING : COLOR_HAZARD;
    draftPoints.forEach((pt, idx) => {
      const id = `draft:pt:${idx}`;
      validIds.add(id);
      const ent = viewer.entities.getOrCreateEntity(id);
      const gh = groundHeight(viewer, ground, id, pt.longitude, pt.latitude);
      ent.position = new Cesium.ConstantPositionProperty(Cesium.Cartesian3.fromDegrees(pt.longitude, pt.latitude, gh + 2));
      if (!ent.point) {
        ent.point = new Cesium.PointGraphics({
          pixelSize: 9,
          color: draftColor,
          outlineColor: Cesium.Color.WHITE,
          outlineWidth: 2,
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        });
      }
    });
    if (draftPoints.length >= 2) {
      const id = 'draft:line';
      validIds.add(id);
      const lineEnt = viewer.entities.getOrCreateEntity(id);
      const positions = Cesium.Cartesian3.fromDegreesArray(draftPoints.flatMap((c) => [c.longitude, c.latitude]));
      if (!lineEnt.polyline) {
        lineEnt.polyline = new Cesium.PolylineGraphics({
          width: 2.5,
          clampToGround: true,
          material: new Cesium.PolylineDashMaterialProperty({
            color: draftColor,
            gapColor: Cesium.Color.TRANSPARENT,
            dashLength: 10,
          }),
        });
      }
      lineEnt.polyline.positions = new Cesium.ConstantProperty(
        draftPoints.length >= 3 && (draftMode === 'hazard_zone' || draftMode === 'search_sector')
          ? [...positions, positions[0]]
          : positions,
      );
    }
    if (draftPoints.length >= 3 && (draftMode === 'hazard_zone' || draftMode === 'search_sector')) {
      const id = 'draft:poly';
      validIds.add(id);
      const polyEnt = viewer.entities.getOrCreateEntity(id);
      const positions = Cesium.Cartesian3.fromDegreesArray(draftPoints.flatMap((c) => [c.longitude, c.latitude]));
      if (!polyEnt.polygon) {
        polyEnt.polygon = new Cesium.PolygonGraphics({
          material: draftColor.withAlpha(0.14),
          classificationType: Cesium.ClassificationType.BOTH,
        });
      }
      polyEnt.polygon.hierarchy = new Cesium.ConstantProperty(new Cesium.PolygonHierarchy(positions));
    }
  }

  for (const entity of viewer.entities.values.slice()) {
    const id = String(entity.id);
    if (
      (id.startsWith('participant:') ||
        id.startsWith('ann:') ||
        id.startsWith('annb:') ||
        id.startsWith('annl:') ||
        id.startsWith('draft:')) &&
      !validIds.has(id)
    ) {
      viewer.entities.remove(entity);
    }
  }

  viewer.scene.requestRender();
}

function setView(viewer: Cesium.Viewer, view: MapView): void {
  const { scene, camera } = viewer;
  const canvas = scene.canvas;
  const centre = new Cesium.Cartesian2(canvas.clientWidth / 2, canvas.clientHeight / 2);
  const target =
    scene.globe.pick(camera.getPickRay(centre)!, scene) ?? camera.pickEllipsoid(centre, scene.globe.ellipsoid);
  scene.screenSpaceCameraController.enableTilt = view === '3d';
  if (!target) return;
  const range = Math.max(Cesium.Cartesian3.distance(camera.positionWC, target), 200);
  camera.flyToBoundingSphere(new Cesium.BoundingSphere(target, 0), {
    offset: new Cesium.HeadingPitchRange(camera.heading, view === '2d' ? PITCH_2D : PITCH_3D, range),
    duration: 0.8,
  });
}

export function CesiumMap({
  onMapClick,
  showIncidentLayers = false,
  overrideKeyframe = null,
  overrideAnnotations,
  overrideParticipants,
  overrideDroneTracks,
  focusLocation = null,
}: CesiumMapProps = {}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const viewerRef = useRef<Cesium.Viewer | null>(null);
  const groundRef = useRef<Map<string, number>>(new Map());
  const viewerConnectedRef = useRef<boolean>(socketClient.status === 'connected');
  const onMapClickRef = useRef(onMapClick);
  onMapClickRef.current = onMapClick;
  const overrideKeyframeRef = useRef(overrideKeyframe);
  overrideKeyframeRef.current = overrideKeyframe;
  const overrideAnnotationsRef = useRef(overrideAnnotations);
  overrideAnnotationsRef.current = overrideAnnotations;
  const overrideParticipantsRef = useRef(overrideParticipants);
  overrideParticipantsRef.current = overrideParticipants;
  const overrideDroneTracksRef = useRef(overrideDroneTracks);
  overrideDroneTracksRef.current = overrideDroneTracks;
  const [view, setViewState] = useState<MapView>('3d');

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const viewer = new Cesium.Viewer(container, viewerOptions());
    viewerRef.current = viewer;
    tuneScene(viewer);
    const ground = groundRef.current;
    ground.clear();
    const flownHome = { current: false };
    const lastPanSeq = { current: 0 };

    const resyncAll = () => {
      if (viewer.isDestroyed()) return;
      syncEntities(
        viewer,
        useTelemetryStore.getState(),
        flownHome,
        ground,
        viewerConnectedRef.current,
        overrideKeyframeRef.current,
        overrideDroneTracksRef.current,
      );
      if (showIncidentLayers) {
        const incState = useIncidentStore.getState();
        syncIncidentEntities(
          viewer,
          ground,
          overrideParticipantsRef.current ?? incState.participants,
          overrideAnnotationsRef.current ?? incState.annotations,
          incState.__runtimeFlags,
          overrideKeyframeRef.current,
          incState.mapTool.draftPoints,
          incState.mapTool.mode,
        );
      }
    };

    void applyTerrain(viewer, config.mapTerrain, () => {
      ground.clear();
      resyncAll();
    });

    // Read-only diagnostic scene bridge
    window.__aegisMapProbe = {
      isSettled(): boolean {
        if (viewer.isDestroyed()) return false;
        const stats = (Cesium.RequestScheduler as unknown as { statistics?: { numberOfActiveRequests?: number } }).statistics;
        const activeReqs = stats?.numberOfActiveRequests ?? 0;
        return activeReqs === 0 && viewer.scene.globe.tilesLoaded;
      },
      listEntities() {
        if (viewer.isDestroyed()) return [];
        const now = Cesium.JulianDate.now();
        return viewer.entities.values.map((ent) => {
          const pos = ent.position?.getValue(now) ?? null;
          let cartographic: { latitude: number; longitude: number; height: number } | null = null;
          let canvasXY: { x: number; y: number } | null = null;
          if (pos) {
            const c = Cesium.Cartographic.fromCartesian(pos);
            cartographic = {
              latitude: Cesium.Math.toDegrees(c.latitude),
              longitude: Cesium.Math.toDegrees(c.longitude),
              height: c.height,
            };
            const win = Cesium.SceneTransforms.worldToWindowCoordinates(viewer.scene, pos);
            if (win) canvasXY = { x: Math.round(win.x), y: Math.round(win.y) };
          }
          const lbl = ent.label?.text?.getValue(now);
          return {
            id: String(ent.id),
            shown: ent.show !== false,
            labelText: typeof lbl === 'string' ? lbl : null,
            cartographic,
            canvasXY,
          };
        });
      },
      projectDegreesToCanvas(lat: number, lon: number, height = 0) {
        if (viewer.isDestroyed()) return null;
        const pos = Cesium.Cartesian3.fromDegrees(lon, lat, height);
        const win = Cesium.SceneTransforms.worldToWindowCoordinates(viewer.scene, pos);
        return win ? { x: Math.round(win.x), y: Math.round(win.y) } : null;
      },
      cameraState() {
        const c = viewer.camera.positionCartographic;
        return {
          lat: Cesium.Math.toDegrees(c.latitude),
          lon: Cesium.Math.toDegrees(c.longitude),
          height: c.height,
          headingDeg: Cesium.Math.toDegrees(viewer.camera.heading),
          pitchDeg: Cesium.Math.toDegrees(viewer.camera.pitch),
        };
      },
    };

    const handler = new Cesium.ScreenSpaceEventHandler(viewer.scene.canvas);
    handler.setInputAction((movement: Cesium.ScreenSpaceEventHandler.PositionedEvent) => {
      const mode = useIncidentStore.getState().mapTool.mode;
      if (onMapClickRef.current && mode !== 'select') {
        const ray = viewer.camera.getPickRay(movement.position);
        const cartesian =
          (ray ? viewer.scene.globe.pick(ray, viewer.scene) : undefined) ??
          viewer.camera.pickEllipsoid(movement.position, viewer.scene.globe.ellipsoid);
        if (cartesian) {
          const carto = Cesium.Cartographic.fromCartesian(cartesian);
          onMapClickRef.current({
            latitude: Cesium.Math.toDegrees(carto.latitude),
            longitude: Cesium.Math.toDegrees(carto.longitude),
          });
        }
        return;
      }

      const picked = viewer.scene.pick(movement.position);
      const entityId = picked?.id instanceof Cesium.Entity ? String(picked.id.id) : null;
      if (!entityId) return;
      const deviceId = ownerId(entityId);
      if (entityId.startsWith('track:') || entityId.startsWith('fov')) return;
      const { devices, select } = useTelemetryStore.getState();
      if (devices.some((d) => d.id === deviceId && d.type === 'drone')) {
        select(deviceId, useIncidentStore.getState().__runtimeFlags);
      }
    }, Cesium.ScreenSpaceEventType.LEFT_CLICK);

    viewerConnectedRef.current = socketClient.status === 'connected';
    const unsubSocketStatus = socketClient.onStatus((s) => {
      viewerConnectedRef.current = s === 'connected';
      resyncAll();
    });

    resyncAll();
    const unsubTelemetry = useTelemetryStore.subscribe((state) => {
      syncEntities(
        viewer,
        state,
        flownHome,
        ground,
        viewerConnectedRef.current,
        overrideKeyframeRef.current,
        overrideDroneTracksRef.current,
      );
      panToDevice(viewer, state, lastPanSeq, ground);
    });

    let unsubIncident = () => {};
    if (showIncidentLayers) {
      unsubIncident = useIncidentStore.subscribe((st) => {
        syncIncidentEntities(
          viewer,
          ground,
          overrideParticipantsRef.current ?? st.participants,
          overrideAnnotationsRef.current ?? st.annotations,
          st.__runtimeFlags,
          overrideKeyframeRef.current,
          st.mapTool.draftPoints,
          st.mapTool.mode,
        );
      });
    }

    // Periodic freshness ticker so drones immediately dim and mark [STALE]/[OFFLINE] when updates stop.
    const freshnessTimer = setInterval(resyncAll, 1000);

    return () => {
      clearInterval(freshnessTimer);
      delete window.__aegisMapProbe;
      unsubSocketStatus();
      unsubTelemetry();
      unsubIncident();
      handler.destroy();
      viewerRef.current = null;
      viewer.destroy();
    };
  }, [showIncidentLayers]);

  // Re-sync when review scrubber / override props change
  useEffect(() => {
    const viewer = viewerRef.current;
    if (!viewer || viewer.isDestroyed()) return;
    const flownHome = { current: true };
    const ground = groundRef.current;
    if (overrideKeyframe !== null) {
      syncEntities(
        viewer,
        useTelemetryStore.getState(),
        flownHome,
        ground,
        viewerConnectedRef.current,
        overrideKeyframe,
        overrideDroneTracks,
      );
    }
    if (showIncidentLayers) {
      const incState = useIncidentStore.getState();
      syncIncidentEntities(
        viewer,
        ground,
        overrideParticipants ?? incState.participants,
        overrideAnnotations ?? incState.annotations,
        incState.__runtimeFlags,
        overrideKeyframe,
        incState.mapTool.draftPoints,
        incState.mapTool.mode,
      );
    }
  }, [overrideKeyframe, overrideAnnotations, overrideParticipants, overrideDroneTracks, showIncidentLayers]);

  useEffect(() => {
    const viewer = viewerRef.current;
    if (!viewer || viewer.isDestroyed() || !focusLocation) return;
    const focusKey = `focus:${focusLocation.lat.toFixed(4)},${focusLocation.lon.toFixed(4)}`;
    const terrainH = groundHeight(viewer, groundRef.current, focusKey, focusLocation.lon, focusLocation.lat);
    viewer.camera.flyTo({
      destination: Cesium.Cartesian3.fromDegrees(focusLocation.lon, focusLocation.lat, terrainH + PAN_MIN_HEIGHT_M),
      orientation: { heading: 0, pitch: PITCH_2D, roll: 0 },
      duration: 0.7,
    });
  }, [focusLocation]);

  const choose = (next: MapView) => {
    const viewer = viewerRef.current;
    if (!viewer || next === view) return;
    setViewState(next);
    setView(viewer, next);
  };

  return (
    <>
      <div ref={containerRef} className="map-container" data-testid={TESTIDS.mapCanvas} />
      <div className="map-view-toggle" role="group" aria-label="Map view" data-testid={TESTIDS.mapViewToggle}>
        {(['2d', '3d'] as const).map((v) => (
          <button
            key={v}
            type="button"
            className={v === view ? 'active' : undefined}
            aria-pressed={v === view}
            data-testid={v === '2d' ? TESTIDS.mapView2d : TESTIDS.mapView3d}
            onClick={() => choose(v)}
          >
            {v.toUpperCase()}
          </button>
        ))}
      </div>
    </>
  );
}
