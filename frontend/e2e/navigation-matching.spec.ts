import { test, expect } from '@playwright/test';
import { INITIAL_ARRIVAL_STATE, INITIAL_OFF_ROUTE_STATE, matchPositionToRoute, updateArrivalState, updateOffRouteState } from '../src/navigation';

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
  expect(laterPart!.progressMeters).toBeGreaterThan(500);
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
