import { test, expect } from '@playwright/test';
import { INITIAL_OFF_ROUTE_STATE, matchPositionToRoute, updateOffRouteState } from '../src/navigation';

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
