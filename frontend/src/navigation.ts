export type RouteMatch = {
  distanceFromRoute: number;
  lineIndex: number;
  componentCount: number;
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
 * Joins OSM way geometries when their endpoints coincide. Disconnected
 * components remain separate; ambiguous junctions are deliberately not
 * guessed, because a wrong join would create false navigation progress.
 */
export function connectRouteSegments(
  geometry: GeoJSON.Geometry,
  maxGapMeters = 20,
): GeoJSON.MultiLineString {
  const input: Coordinate[][] = geometry.type === 'LineString'
    ? [geometry.coordinates as Coordinate[]]
    : geometry.type === 'MultiLineString'
      ? geometry.coordinates as Coordinate[][]
      : [];
  const remaining = input
    .filter(line => line.length >= 2)
    .map(line => line.map(point => [point[0], point[1]] as Coordinate));
  // Count endpoint incidence before stitching. A node with three or more
  // incident ways is a junction; joining through it would invent a route order.
  const endpoints = remaining.flatMap(line => [line[0], line[line.length - 1]]);
  const endpointGroups: { point: Coordinate; count: number }[] = [];
  for (const endpoint of endpoints) {
    let group = endpointGroups.find(candidate => distance(candidate.point, endpoint) <= maxGapMeters);
    if (!group) {
      group = { point: endpoint, count: 0 };
      endpointGroups.push(group);
    }
    group.count += 1;
  }
  const branchPoints = endpointGroups.filter(group => group.count > 2).map(group => group.point);
  const isBranch = (point: Coordinate) => branchPoints.some(branch => distance(branch, point) <= maxGapMeters);
  const chains: Coordinate[][] = [];

  while (remaining.length > 0) {
    const chain = remaining.shift()!;
    let changed = true;
    while (changed) {
      changed = false;
      const candidates: { index: number; side: 'head' | 'tail'; reverse: boolean; gap: number }[] = [];
      for (let index = 0; index < remaining.length; index += 1) {
        const candidate = remaining[index];
        const candidateHeadIsBranch = isBranch(candidate[0]);
        const candidateTailIsBranch = isBranch(candidate[candidate.length - 1]);
        const chainHeadIsBranch = isBranch(chain[0]);
        const chainTailIsBranch = isBranch(chain[chain.length - 1]);
        const distances = [
          ...(!chainTailIsBranch && !candidateHeadIsBranch ? [{ side: 'tail' as const, reverse: false, gap: distance(chain[chain.length - 1], candidate[0]) }] : []),
          ...(!chainTailIsBranch && !candidateTailIsBranch ? [{ side: 'tail' as const, reverse: true, gap: distance(chain[chain.length - 1], candidate[candidate.length - 1]) }] : []),
          ...(!chainHeadIsBranch && !candidateTailIsBranch ? [{ side: 'head' as const, reverse: false, gap: distance(chain[0], candidate[candidate.length - 1]) }] : []),
          ...(!chainHeadIsBranch && !candidateHeadIsBranch ? [{ side: 'head' as const, reverse: true, gap: distance(chain[0], candidate[0]) }] : []),
        ];
        for (const option of distances) {
          if (option.gap <= maxGapMeters) candidates.push({ index, ...option });
        }
      }
      // Evaluate the two chain ends independently. A valid route may have
      // one member attached at the head and another at the tail in the same pass.
      const bySide = (side: 'head' | 'tail') => candidates
        .filter(candidate => candidate.side === side)
        .sort((a, b) => a.gap - b.gap);
      const head = bySide('head');
      const tail = bySide('tail');
      const unique = (items: typeof candidates) =>
        items.length > 0 && (!items[1] || items[1].gap - items[0].gap >= 2) ? items[0] : null;
      const options = [unique(head), unique(tail)].filter((item): item is NonNullable<typeof item> => item !== null);
      options.sort((a, b) => a.gap - b.gap);
      const best = options[0];
      if (!best) break;
      const [segment] = remaining.splice(best.index, 1);
      const oriented = best.reverse ? [...segment].reverse() : segment;
      if (best.side === 'tail') {
        chain.push(...oriented.slice(1));
      } else {
        chain.unshift(...oriented.slice(0, -1));
      }
      changed = true;
    }
    chains.push(chain);
  }
  return { type: 'MultiLineString', coordinates: chains };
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
  let best: RouteMatch | null = null;

  lines.forEach((line, lineIndex) => {
    const segments: { a: Coordinate; b: Coordinate; startMeters: number; length: number }[] = [];
    let lineTotalMeters = 0;
    for (let index = 0; index < line.length - 1; index += 1) {
      const a = line[index];
      const b = line[index + 1];
      const length = distance(a, b);
      if (!Number.isFinite(length) || length <= 0) continue;
      segments.push({ a, b, startMeters: lineTotalMeters, length });
      lineTotalMeters += length;
    }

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
          lineIndex,
          componentCount: lines.length,
          progressMeters,
          remainingMeters: Math.max(0, lineTotalMeters - progressMeters),
          totalMeters: lineTotalMeters,
          snappedCoordinate: snapped,
        };
      }
    }
  });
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


/** Reverses route traversal order for an explicitly selected opposite direction. */
export function reverseRouteGeometry(geometry: GeoJSON.Geometry): GeoJSON.Geometry {
  if (geometry.type === 'LineString') return { ...geometry, coordinates: [...geometry.coordinates].reverse() };
  if (geometry.type === 'MultiLineString') return { ...geometry, coordinates: [...geometry.coordinates].reverse().map(line => [...line].reverse()) };
  return geometry;
}
