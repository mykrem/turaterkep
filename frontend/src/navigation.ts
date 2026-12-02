export type RouteMatch = {
  distanceFromRoute: number;
  progressMeters: number;
  remainingMeters: number;
  totalMeters: number;
  snappedCoordinate: [number, number];
};

type Coordinate = [number, number];

const EARTH_RADIUS = 6371000;

function distance(a: Coordinate, b: Coordinate): number {
  const radians = (value: number) => value * Math.PI / 180;
  const dLat = radians(b[1] - a[1]);
  const dLon = radians(b[0] - a[0]);
  const lat1 = radians(a[1]);
  const lat2 = radians(b[1]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

/**
 * Finds the closest point on a LineString/MultiLineString and estimates
 * progress along its ordered coordinate parts. No turn instructions are
 * inferred: OSM relation member order is not guaranteed to be navigable.
 */
export function matchPositionToRoute(
  geometry: GeoJSON.Geometry,
  position: Coordinate,
): RouteMatch | null {
  const lines: Coordinate[][] = geometry.type === 'LineString'
    ? [geometry.coordinates as Coordinate[]]
    : geometry.type === 'MultiLineString'
      ? geometry.coordinates as Coordinate[][]
      : [];
  const segments: { a: Coordinate; b: Coordinate; startMeters: number; length: number }[] = [];
  let totalMeters = 0;

  for (const line of lines) {
    for (let index = 0; index < line.length - 1; index += 1) {
      const a = line[index];
      const b = line[index + 1];
      const length = distance(a, b);
      if (!Number.isFinite(length) || length <= 0) continue;
      segments.push({ a, b, startMeters: totalMeters, length });
      totalMeters += length;
    }
  }
  if (segments.length === 0) return null;

  let best: RouteMatch | null = null;
  for (const segment of segments) {
    const latitudeScale = Math.cos(position[1] * Math.PI / 180);
    const ax = (segment.a[0] - position[0]) * latitudeScale;
    const ay = segment.a[1] - position[1];
    const bx = (segment.b[0] - position[0]) * latitudeScale;
    const by = segment.b[1] - position[1];
    const dx = bx - ax;
    const dy = by - ay;
    const denominator = dx * dx + dy * dy;
    const fraction = denominator === 0 ? 0 : Math.max(0, Math.min(1, -(ax * dx + ay * dy) / denominator));
    const snapped: Coordinate = [
      segment.a[0] + (segment.b[0] - segment.a[0]) * fraction,
      segment.a[1] + (segment.b[1] - segment.a[1]) * fraction,
    ];
    const distanceFromRoute = distance(position, snapped);
    if (!best || distanceFromRoute < best.distanceFromRoute) {
      const progressMeters = segment.startMeters + segment.length * fraction;
      best = {
        distanceFromRoute,
        progressMeters,
        remainingMeters: Math.max(0, totalMeters - progressMeters),
        totalMeters,
        snappedCoordinate: snapped,
      };
    }
  }
  return best;
}

export type OffRouteState = {
  isOffRoute: boolean;
  awayFixes: number;
  onRouteFixes: number;
};

export const INITIAL_OFF_ROUTE_STATE: OffRouteState = {
  isOffRoute: false,
  awayFixes: 0,
  onRouteFixes: 0,
};

/**
 * Uses separate enter/exit thresholds to avoid alert flicker near the
 * boundary. Three fixes beyond 50 m enter off-route; two fixes within
 * 35 m clear the warning.
 */
export function updateOffRouteState(
  state: OffRouteState,
  distanceFromRoute: number,
): OffRouteState {
  if (!Number.isFinite(distanceFromRoute) || distanceFromRoute < 0) return state;

  if (state.isOffRoute) {
    if (distanceFromRoute <= 35) {
      const onRouteFixes = state.onRouteFixes + 1;
      return onRouteFixes >= 2
        ? INITIAL_OFF_ROUTE_STATE
        : { isOffRoute: true, awayFixes: 0, onRouteFixes };
    }
    return { isOffRoute: true, awayFixes: 0, onRouteFixes: 0 };
  }

  if (distanceFromRoute > 50) {
    const awayFixes = state.awayFixes + 1;
    return awayFixes >= 3
      ? { isOffRoute: true, awayFixes: 0, onRouteFixes: 0 }
      : { isOffRoute: false, awayFixes, onRouteFixes: 0 };
  }
  return INITIAL_OFF_ROUTE_STATE;
}

export type ArrivalState = {
  consecutiveArrivalFixes: number;
  arrived: boolean;
};

export const INITIAL_ARRIVAL_STATE: ArrivalState = {
  consecutiveArrivalFixes: 0,
  arrived: false,
};

/**
 * Segment-end proximity requires three accurate fixes close to the last
 * coordinate in the currently loaded geometry; this is not necessarily the
 * end of the complete OSM relation.
 * The proximity test is kept separate from route matching for deterministic
 * testing and to avoid declaring arrival from a single noisy GPS fix.
 */
export function updateArrivalState(
  state: ArrivalState,
  remainingMeters: number,
  distanceFromRoute: number,
): ArrivalState {
  if (state.arrived) return state;
  if (!Number.isFinite(remainingMeters) || !Number.isFinite(distanceFromRoute)) return state;
  if (remainingMeters <= 30 && distanceFromRoute <= 35) {
    const consecutiveArrivalFixes = state.consecutiveArrivalFixes + 1;
    return consecutiveArrivalFixes >= 3
      ? { consecutiveArrivalFixes, arrived: true }
      : { consecutiveArrivalFixes, arrived: false };
  }
  return INITIAL_ARRIVAL_STATE;
}
