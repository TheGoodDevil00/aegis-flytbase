import { haversineDistanceM, type GeoPoint } from '@cockpit/protocol';

const EARTH_RADIUS_M = 6371000;
const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

export { haversineDistanceM };

export function destinationPoint(origin: GeoPoint, bearingDeg: number, distanceM: number): GeoPoint {
  const ang = distanceM / EARTH_RADIUS_M;
  const brng = bearingDeg * DEG_TO_RAD;
  const lat1 = origin.latitude * DEG_TO_RAD;
  const lon1 = origin.longitude * DEG_TO_RAD;

  const lat2 = Math.asin(Math.sin(lat1) * Math.cos(ang) + Math.cos(lat1) * Math.sin(ang) * Math.cos(brng));
  const lon2 =
    lon1 +
    Math.atan2(
      Math.sin(brng) * Math.sin(ang) * Math.cos(lat1),
      Math.cos(ang) - Math.sin(lat1) * Math.sin(lat2),
    );

  return { latitude: lat2 * RAD_TO_DEG, longitude: lon2 * RAD_TO_DEG };
}

/**
 * Computes a ground-projected camera FOV wedge polygon from drone position, heading, and range.
 * Horizontal half-FOV defaults to ±28 degrees.
 */
export function computeFovWedge(
  lat: number,
  lon: number,
  headingDeg: number,
  rangeM: number,
  halfFovDeg = 28,
): GeoPoint[] {
  const origin: GeoPoint = { latitude: lat, longitude: lon };
  const leftFar = destinationPoint(origin, headingDeg - halfFovDeg, rangeM);
  const centerFar = destinationPoint(origin, headingDeg, rangeM * 1.04);
  const rightFar = destinationPoint(origin, headingDeg + halfFovDeg, rangeM);
  return [origin, leftFar, centerFar, rightFar];
}

export function polygonCentroid(points: GeoPoint[]): GeoPoint {
  if (points.length === 0) return { latitude: 0, longitude: 0 };
  let latSum = 0;
  let lonSum = 0;
  for (const pt of points) {
    latSum += pt.latitude;
    lonSum += pt.longitude;
  }
  return { latitude: latSum / points.length, longitude: lonSum / points.length };
}

export function formatCoords(pt: GeoPoint | null | undefined): string {
  if (!pt) return 'No position';
  return `${pt.latitude.toFixed(5)}, ${pt.longitude.toFixed(5)}`;
}

export const SITE_HOME_DEFAULT: GeoPoint = { latitude: 18.5613, longitude: 73.6944 };

export const JOIN_LOCATION_PRESETS: Array<{ id: string; label: string; coords: GeoPoint | null }> = [
  { id: 'main_gate', label: 'Main gate (South)', coords: { latitude: 18.5604, longitude: 73.6944 } },
  { id: 'north_access', label: 'North access road', coords: { latitude: 18.5628, longitude: 73.6946 } },
  { id: 'east_warehouse', label: 'East warehouse line', coords: { latitude: 18.5615, longitude: 73.6962 } },
  { id: 'west_staging', label: 'Upwind staging (West)', coords: { latitude: 18.5613, longitude: 73.6928 } },
  { id: 'remote', label: 'No GPS / Remote', coords: null },
];
