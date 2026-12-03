import { CircleLayerSpecification, ExpressionSpecification, FilterSpecification, StyleSpecification } from 'maplibre-gl';
import { POI_LABELS } from './poi';

export const POI_PAINT: CircleLayerSpecification['paint'] = {
  'circle-radius': ['interpolate', ['linear'], ['zoom'], 12, 4, 16, 7],
  'circle-color': ['match', ['get', 'kind'],
    ['peak', 'saddle', 'viewpoint', 'cave_entrance', 'tower', 'observation_tower'], '#8a5a2b',
    ['spring', 'drinking_water'], '#2878d0',
    ['alpine_hut', 'wilderness_hut', 'shelter', 'camp_site', 'picnic_site', 'guest_house', 'hotel'], '#2f7d46',
    ['restaurant', 'cafe', 'pub'], '#c2571a',
    ['bus_stop', 'station', 'halt', 'parking'], '#55606b',
    '#7a3f8f'],
  'circle-stroke-color': '#ffffff',
  'circle-stroke-width': 1.5,
};

/** Line colour from the OSM waymark, e.g. "blue:white:blue_bar". */
export const ROUTE_COLOR: ExpressionSpecification = ['match',
  ['slice', ['get', 'osmc_symbol'], 0, ['index-of', ':', ['get', 'osmc_symbol']]],
  'blue', '#1f5fbf', 'red', '#d0312d', 'yellow', '#e0a800', 'green', '#2e8b3d',
  'purple', '#7a3f9f', 'black', '#333333', 'orange', '#e07b1a', '#647b65'];

export const labelPaint = (color: string) => ({ 'text-color': color, 'text-halo-color': '#ffffff', 'text-halo-width': 1.4 });

const HIKING_POIS: FilterSpecification = ['in', ['get', 'kind'], ['literal', Object.keys(POI_LABELS)]];
const DRIVABLE: FilterSpecification = ['in', ['get', 'kind'], ['literal', ['highway', 'major_road', 'minor_road']]];
const FONT = ['sans-serif'];

/** Style for Protomaps basemap extracts (see scripts/install-offline-country.sh). */
export function protomapsStyle(archiveUrl: string): StyleSpecification {
  const base = { source: 'offline' } as const;
  return {
    version: 8,
    sources: {
      offline: {
        type: 'vector', url: `pmtiles://${archiveUrl}`,
        attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> közreműködők, Protomaps',
      },
    },
    layers: [
      { id: 'background', type: 'background', paint: { 'background-color': '#a9cddd' } },
      { id: 'earth', type: 'fill', ...base, 'source-layer': 'earth', paint: { 'fill-color': '#edf0e8' } },
      { id: 'landcover', type: 'fill', ...base, 'source-layer': 'landcover', filter: ['==', ['get', 'kind'], 'forest'], paint: { 'fill-color': '#cfe0c0', 'fill-opacity': 0.8 } },
      { id: 'landuse', type: 'fill', ...base, 'source-layer': 'landuse', paint: { 'fill-opacity': 0.75, 'fill-color': ['match', ['get', 'kind'],
        ['forest', 'wood'], '#c3dab0',
        ['park', 'nature_reserve', 'national_park', 'protected_area', 'grassland', 'meadow', 'scrub'], '#d8e7c6',
        ['residential', 'industrial', 'commercial'], '#e6e2da',
        ['farmland', 'orchard', 'vineyard'], '#eef0da', '#edf0e8'] } },
      { id: 'water', type: 'fill', ...base, 'source-layer': 'water', filter: ['==', ['geometry-type'], 'Polygon'], paint: { 'fill-color': '#a9cddd' } },
      { id: 'waterway', type: 'line', ...base, 'source-layer': 'water', filter: ['==', ['geometry-type'], 'LineString'], paint: { 'line-color': '#80b9d0', 'line-width': 1.3 } },
      { id: 'buildings', type: 'fill', ...base, 'source-layer': 'buildings', minzoom: 13, paint: { 'fill-color': '#d2cfc5' } },
      { id: 'paths', type: 'line', ...base, 'source-layer': 'roads', minzoom: 11, filter: ['==', ['get', 'kind'], 'path'], paint: { 'line-color': '#9a7b55', 'line-width': 1.3, 'line-dasharray': [3, 2] } },
      { id: 'rail', type: 'line', ...base, 'source-layer': 'roads', minzoom: 9, filter: ['==', ['get', 'kind'], 'rail'], paint: { 'line-color': '#8f8f8f', 'line-width': 1 } },
      { id: 'road-casing', type: 'line', ...base, 'source-layer': 'roads', filter: DRIVABLE, paint: { 'line-color': '#c4bcae', 'line-width': ['interpolate', ['linear'], ['zoom'], 6, 0.6, 14, 5] } },
      { id: 'road', type: 'line', ...base, 'source-layer': 'roads', filter: DRIVABLE, paint: { 'line-color': ['match', ['get', 'kind'], 'highway', '#f2b27a', 'major_road', '#fbe3a6', '#fffdf8'], 'line-width': ['interpolate', ['linear'], ['zoom'], 6, 0.4, 14, 3.4] } },
      { id: 'boundary', type: 'line', ...base, 'source-layer': 'boundaries', paint: { 'line-color': '#9d9a8f', 'line-dasharray': [2, 2], 'line-width': 1 } },
      // No glyphs URL: MapLibre draws the text with local fonts, so labels work offline.
      { id: 'road-label', type: 'symbol', ...base, 'source-layer': 'roads', minzoom: 13, layout: { 'symbol-placement': 'line', 'text-field': ['get', 'name'], 'text-font': FONT, 'text-size': 11 }, paint: labelPaint('#6b6256') },
      { id: 'water-label', type: 'symbol', ...base, 'source-layer': 'water', minzoom: 9, filter: ['==', ['geometry-type'], 'Point'], layout: { 'text-field': ['get', 'name'], 'text-font': FONT, 'text-size': 11 }, paint: labelPaint('#3c7391') },
      { id: 'offline-poi', type: 'circle', ...base, 'source-layer': 'pois', minzoom: 12, filter: HIKING_POIS, paint: POI_PAINT },
      { id: 'offline-poi-label', type: 'symbol', ...base, 'source-layer': 'pois', minzoom: 13, filter: HIKING_POIS, layout: { 'text-field': ['get', 'name'], 'text-font': FONT, 'text-size': 11, 'text-anchor': 'top', 'text-offset': [0, 0.7] }, paint: labelPaint('#4a4036') },
      { id: 'place-label', type: 'symbol', ...base, 'source-layer': 'places', layout: { 'text-field': ['get', 'name'], 'text-font': FONT, 'text-size': ['match', ['get', 'kind'], 'country', 16, 'locality', 13, 11] }, paint: labelPaint('#2b332d') },
    ],
  };
}
