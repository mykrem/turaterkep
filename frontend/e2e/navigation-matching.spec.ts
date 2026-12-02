import { test, expect } from '@playwright/test';
import { connectRouteSegments, INITIAL_ARRIVAL_STATE, INITIAL_OFF_ROUTE_STATE, matchPositionToRoute, updateArrivalState, updateOffRouteState } from '../src/navigation';

test('matches GPS fixes to LineString and MultiLineString route geometry', () => {
  const line: GeoJSON.LineString = {
    type: 'LineString',
    coordinates: [[19, 47], [19.01, 47]],
  };
  const onRoute = matchPositionToRoute(line, [19.005, 47.0001]);
  expect(onRoute).not.toBeNull();
  expect(onRoute!.distanceFromRoute).toBeLessThan(12);
  expect(onRoute!.progressMeters).toBeGreaterThan(300);
  expect(onRoute!.remainingMeters).toBeGreaterThan(300);

  const multi: GeoJSON.MultiLineString = {
    type: 'MultiLineString',
    coordinates: [
      [[19, 47], [19.005, 47]],
      [[19.01, 47], [19.015, 47]],
    ],
  };
  const laterPart = matchPositionToRoute(multi, [19.0125, 47]);
  expect(laterPart).not.toBeNull();
  // Disconnected components have independent progress; do not invent a
  // cumulative distance across the gap between them.
  expect(laterPart!.progressMeters).toBeGreaterThan(150);
  expect(laterPart!.progressMeters).toBeLessThan(250);
  expect(laterPart!.distanceFromRoute).toBeLessThan(1);
});

test('off-route warning uses consecutive fixes and separate recovery threshold', () => {
  let state = INITIAL_OFF_ROUTE_STATE;
  state = updateOffRouteState(state, 60);
  expect(state.isOffRoute).toBe(false);
  state = updateOffRouteState(state, 75);
  expect(state.isOffRoute).toBe(false);
  state = updateOffRouteState(state, 55);
  expect(state.isOffRoute).toBe(true);

  state = updateOffRouteState(state, 42);
  expect(state.isOffRoute).toBe(true);
  state = updateOffRouteState(state, 30);
  expect(state.isOffRoute).toBe(true);
  state = updateOffRouteState(state, 28);
  expect(state.isOffRoute).toBe(false);
});

test('invalid route distance does not change off-route state', () => {
  const state = updateOffRouteState(INITIAL_OFF_ROUTE_STATE, Number.NaN);
  expect(state).toEqual(INITIAL_OFF_ROUTE_STATE);
});

test('arrival requires three consecutive accurate fixes near the route end', () => {
  let state = INITIAL_ARRIVAL_STATE;
  state = updateArrivalState(state, 20, 10);
  expect(state.arrived).toBe(false);
  state = updateArrivalState(state, 18, 12);
  expect(state.arrived).toBe(false);
  state = updateArrivalState(state, 15, 8);
  expect(state.arrived).toBe(true);
  expect(updateArrivalState(state, 0, 0).arrived).toBe(true);
});

test('arrival counter resets when GPS leaves the endpoint tolerance', () => {
  let state = updateArrivalState(INITIAL_ARRIVAL_STATE, 20, 10);
  state = updateArrivalState(state, 22, 12);
  state = updateArrivalState(state, 40, 10);
  expect(state).toEqual(INITIAL_ARRIVAL_STATE);
  state = updateArrivalState(state, 10, 40);
  expect(state).toEqual(INITIAL_ARRIVAL_STATE);
});


test('connects reversed OSM way members into one continuous route line', () => {
  const connected = connectRouteSegments({
    type: 'MultiLineString',
    coordinates: [
      [[19.001, 47.001], [19.002, 47.002]],
      [[19.001, 47.001], [19.000, 47.000]],
      [[19.003, 47.003], [19.002, 47.002]],
    ],
  });
  expect(connected.coordinates).toHaveLength(1);
  expect(connected.coordinates[0]).toHaveLength(4);
  expect(connected.coordinates[0][0]).toEqual([19.000, 47.000]);
  expect(connected.coordinates[0][3]).toEqual([19.003, 47.003]);
});

test('keeps disconnected route components separate and measures progress on the nearest component', () => {
  const geometry = connectRouteSegments({
    type: 'MultiLineString',
    coordinates: [
      [[19.000, 47.000], [19.001, 47.001]],
      [[19.100, 47.100], [19.101, 47.101]],
    ],
  });
  expect(geometry.coordinates).toHaveLength(2);
  const match = matchPositionToRoute(geometry, [19.1005, 47.1005]);
  expect(match?.lineIndex).toBe(1);
  expect(match?.componentCount).toBe(2);
  expect(match?.totalMeters).toBeLessThan(150);
});


test('does not invent an ordering through a three-way OSM junction', () => {
  const geometry = connectRouteSegments({
    type: 'MultiLineString',
    coordinates: [
      [[19.000, 47.000], [19.001, 47.001]],
      [[19.001, 47.001], [19.002, 47.000]],
      [[19.001, 47.001], [19.001, 47.002]],
    ],
  });
  expect(geometry.coordinates).toHaveLength(3);
});


test('reverses a LineString for opposite-direction navigation', async () => {
  const { reverseRouteGeometry } = await import('../src/navigation');
  const line: GeoJSON.LineString = { type: 'LineString', coordinates: [[19, 47], [19.01, 47], [19.02, 47]] };
  const reversed = reverseRouteGeometry(line) as GeoJSON.LineString;
  expect(reversed.coordinates).toEqual([[19.02, 47], [19.01, 47], [19, 47]]);
  const forwardMatch = matchPositionToRoute(line, [19.005, 47])!;
  const reverseMatch = matchPositionToRoute(reversed, [19.005, 47])!;
  expect(reverseMatch.remainingMeters).toBeLessThan(forwardMatch.remainingMeters);
});

test('reverses MultiLineString member order and each member direction', async () => {
  const { reverseRouteGeometry } = await import('../src/navigation');
  const geometry: GeoJSON.MultiLineString = { type: 'MultiLineString', coordinates: [[[19, 47], [19.01, 47]], [[19.01, 47], [19.02, 47]]] };
  const reversed = reverseRouteGeometry(geometry) as GeoJSON.MultiLineString;
  expect(reversed.coordinates).toEqual([[[19.02, 47], [19.01, 47]], [[19.01, 47], [19, 47]]]);
});
