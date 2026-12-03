import { CircleLayerSpecification, ExpressionFilterSpecification, ExpressionSpecification, FilterSpecification, StyleSpecification } from 'maplibre-gl';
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

/** Softened line colour from the OSM waymark, e.g. "blue:white:blue_bar". */
export const ROUTE_COLOR: ExpressionSpecification = ['match',
  ['slice', ['get', 'osmc_symbol'], 0, ['index-of', ':', ['get', 'osmc_symbol']]],
  'blue', '#4a7fb5', 'red', '#c0605a', 'yellow', '#c9a13b', 'green', '#5c9460',
  'purple', '#8a6ba3', 'black', '#5a5a5a', 'orange', '#cc8a4b', '#7d8f78'];

export const routeWidth = (scale: number): ExpressionSpecification =>
  ['interpolate', ['linear'], ['zoom'], 8, 0.9 * scale, 12, 1.6 * scale, 16, 2.8 * scale];

/** Shared palette of the online and offline maps. */
const C = {
  land: '#f3f1e9', forest: '#cfe0b9', grass: '#e2ebcf', farm: '#f0eedc', urban: '#e9e5dd', rock: '#e4dfd6',
  sand: '#f1e8cb', water: '#a9d3e0', waterLine: '#8fc3d4', building: '#dcd6cb', boundary: '#b3a99a',
  motorway: '#f4bf7f', main: '#f9dc9f', road: '#ffffff', casing: '#d8d0c2', path: '#a98f6f', rail: '#bdb6ab',
};

const OSM_ATTRIBUTION = '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> közreműködők';

export const labelPaint = (color: string) => ({ 'text-color': color, 'text-halo-color': '#ffffff', 'text-halo-width': 1.4 });

const HIKING_POIS: FilterSpecification = ['in', ['get', 'kind'], ['literal', Object.keys(POI_LABELS)]];
const DRIVABLE: FilterSpecification = ['in', ['get', 'kind'], ['literal', ['highway', 'major_road', 'minor_road']]];
const FONT = ['sans-serif'];

const roadWidth = (scale: number): ExpressionSpecification =>
  ['interpolate', ['exponential', 1.4], ['zoom'], 6, 0.4 * scale, 12, 1.6 * scale, 16, 7 * scale];
const classIn = (...values: string[]): ExpressionFilterSpecification => ['in', ['get', 'class'], ['literal', values]];
const PATHS = classIn('path', 'track');
const NAME: ExpressionSpecification = ['coalesce', ['get', 'name:hu'], ['get', 'name']];

/** Outdoor style for OpenMapTiles-schema vector tiles. */
export function openMapTilesStyle(tileUrl: string, online: boolean): StyleSpecification {
  const base = { source: 'base' } as const;
  return {
    version: 8,
    sources: {
      base: { type: 'vector', url: tileUrl, ...(online ? {} : { attribution: OSM_ATTRIBUTION }) },
      ...(online ? { terrain: {
        type: 'raster-dem' as const, tiles: ['https://tiles.mapterhorn.com/{z}/{x}/{y}.webp'], tileSize: 512,
        maxzoom: 12, encoding: 'terrarium' as const, attribution: '<a href="https://mapterhorn.com/attribution">© Mapterhorn</a>',
      } } : {}),
    },
    layers: [
      { id: 'background', type: 'background', paint: { 'background-color': C.land } },
      { id: 'landuse', type: 'fill', ...base, 'source-layer': 'landuse', filter: classIn('residential', 'suburb', 'commercial', 'industrial', 'retail'), paint: { 'fill-color': C.urban, 'fill-opacity': 0.7 } },
      { id: 'landcover', type: 'fill', ...base, 'source-layer': 'landcover', paint: { 'fill-opacity': 0.85, 'fill-color': ['match', ['get', 'class'], 'wood', C.forest, 'grass', C.grass, 'farmland', C.farm, 'rock', C.rock, 'sand', C.sand, 'wetland', '#dbe8d8', 'ice', '#ffffff', C.land] } },
      { id: 'park', type: 'fill', ...base, 'source-layer': 'park', paint: { 'fill-color': C.forest, 'fill-opacity': 0.25 } },
      ...(online ? [{ id: 'hillshade', type: 'hillshade' as const, source: 'terrain', paint: { 'hillshade-exaggeration': 0.32, 'hillshade-shadow-color': '#6d6a5a', 'hillshade-highlight-color': '#ffffff', 'hillshade-accent-color': '#8d8a76' } }] : []),
      { id: 'water', type: 'fill', ...base, 'source-layer': 'water', filter: ['==', ['geometry-type'], 'Polygon'], paint: { 'fill-color': C.water } },
      { id: 'waterway', type: 'line', ...base, 'source-layer': 'waterway', paint: { 'line-color': C.waterLine, 'line-width': ['interpolate', ['linear'], ['zoom'], 8, 0.5, 14, 1.6] } },
      { id: 'building', type: 'fill', ...base, 'source-layer': 'building', minzoom: 13, paint: { 'fill-color': C.building, 'fill-opacity': 0.8 } },
      { id: 'path', type: 'line', ...base, 'source-layer': 'transportation', minzoom: 12, filter: PATHS, paint: { 'line-color': C.path, 'line-width': ['interpolate', ['linear'], ['zoom'], 12, 0.6, 16, 1.6], 'line-dasharray': [3, 2] } },
      { id: 'rail', type: 'line', ...base, 'source-layer': 'transportation', minzoom: 9, filter: classIn('rail', 'transit'), paint: { 'line-color': C.rail, 'line-width': 1 } },
      { id: 'road-casing', type: 'line', ...base, 'source-layer': 'transportation', minzoom: 9, filter: classIn('motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'minor', 'service'), layout: { 'line-cap': 'round' }, paint: { 'line-color': C.casing, 'line-width': roadWidth(1.25) } },
      { id: 'road-minor', type: 'line', ...base, 'source-layer': 'transportation', minzoom: 11, filter: classIn('tertiary', 'minor', 'service'), layout: { 'line-cap': 'round' }, paint: { 'line-color': C.road, 'line-width': roadWidth(0.8) } },
      { id: 'road-main', type: 'line', ...base, 'source-layer': 'transportation', minzoom: 6, filter: classIn('trunk', 'primary', 'secondary'), layout: { 'line-cap': 'round' }, paint: { 'line-color': C.main, 'line-width': roadWidth(1) } },
      { id: 'road-motorway', type: 'line', ...base, 'source-layer': 'transportation', minzoom: 5, filter: classIn('motorway'), layout: { 'line-cap': 'round' }, paint: { 'line-color': C.motorway, 'line-width': roadWidth(1.2) } },
      { id: 'boundary', type: 'line', ...base, 'source-layer': 'boundary', filter: ['all', ['<=', ['get', 'admin_level'], 4], ['!=', ['get', 'maritime'], 1]], paint: { 'line-color': C.boundary, 'line-dasharray': [3, 2], 'line-width': ['case', ['==', ['get', 'admin_level'], 2], 1.2, 0.6] } },
      { id: 'road-label', type: 'symbol', ...base, 'source-layer': 'transportation_name', minzoom: 14, layout: { 'symbol-placement': 'line', 'text-field': NAME, 'text-font': FONT, 'text-size': 11 }, paint: labelPaint('#7a7166') },
      { id: 'water-label', type: 'symbol', ...base, 'source-layer': 'water_name', layout: { 'text-field': NAME, 'text-font': FONT, 'text-size': 11 }, paint: labelPaint('#4f8ba1') },
      { id: 'peak-label', type: 'symbol', ...base, 'source-layer': 'mountain_peak', minzoom: 11, layout: { 'text-field': ['concat', '▲\n', ['coalesce', ['get', 'name'], ''], ['case', ['has', 'ele'], ['concat', '\n', ['to-string', ['get', 'ele']], ' m'], '']], 'text-font': FONT, 'text-size': 11 }, paint: labelPaint('#6b5a45') },
      ...(online ? [] : [{ id: 'offline-poi', type: 'circle' as const, ...base, 'source-layer': 'poi', minzoom: 13, paint: POI_PAINT }]),
      { id: 'place-label', type: 'symbol', ...base, 'source-layer': 'place', filter: ['!', classIn('continent')], layout: { 'text-field': NAME, 'text-font': FONT, 'text-size': ['match', ['get', 'class'], 'country', 15, 'city', 15, 'town', 13, 11], 'symbol-sort-key': ['coalesce', ['get', 'rank'], 99] }, paint: labelPaint('#3c4238') },
    ],
  };
}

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
      { id: 'background', type: 'background', paint: { 'background-color': C.water } },
      { id: 'earth', type: 'fill', ...base, 'source-layer': 'earth', paint: { 'fill-color': C.land } },
      { id: 'landcover', type: 'fill', ...base, 'source-layer': 'landcover', filter: ['==', ['get', 'kind'], 'forest'], paint: { 'fill-color': C.forest, 'fill-opacity': 0.8 } },
      { id: 'landuse', type: 'fill', ...base, 'source-layer': 'landuse', paint: { 'fill-opacity': 0.75, 'fill-color': ['match', ['get', 'kind'],
        ['forest', 'wood'], C.forest,
        ['park', 'nature_reserve', 'national_park', 'protected_area', 'grassland', 'meadow', 'scrub'], C.grass,
        ['residential', 'industrial', 'commercial'], C.urban,
        ['farmland', 'orchard', 'vineyard'], C.farm, C.land] } },
      { id: 'water', type: 'fill', ...base, 'source-layer': 'water', filter: ['==', ['geometry-type'], 'Polygon'], paint: { 'fill-color': C.water } },
      { id: 'waterway', type: 'line', ...base, 'source-layer': 'water', filter: ['==', ['geometry-type'], 'LineString'], paint: { 'line-color': C.waterLine, 'line-width': 1.3 } },
      { id: 'buildings', type: 'fill', ...base, 'source-layer': 'buildings', minzoom: 13, paint: { 'fill-color': C.building } },
      { id: 'paths', type: 'line', ...base, 'source-layer': 'roads', minzoom: 11, filter: ['==', ['get', 'kind'], 'path'], paint: { 'line-color': C.path, 'line-width': 1.1, 'line-dasharray': [3, 2] } },
      { id: 'rail', type: 'line', ...base, 'source-layer': 'roads', minzoom: 9, filter: ['==', ['get', 'kind'], 'rail'], paint: { 'line-color': C.rail, 'line-width': 1 } },
      { id: 'road-casing', type: 'line', ...base, 'source-layer': 'roads', filter: DRIVABLE, paint: { 'line-color': C.casing, 'line-width': ['interpolate', ['linear'], ['zoom'], 6, 0.6, 14, 5] } },
      { id: 'road', type: 'line', ...base, 'source-layer': 'roads', filter: DRIVABLE, paint: { 'line-color': ['match', ['get', 'kind'], 'highway', C.motorway, 'major_road', C.main, C.road], 'line-width': ['interpolate', ['linear'], ['zoom'], 6, 0.4, 14, 3.4] } },
      { id: 'boundary', type: 'line', ...base, 'source-layer': 'boundaries', paint: { 'line-color': C.boundary, 'line-dasharray': [2, 2], 'line-width': 1 } },
      // No glyphs URL: MapLibre draws the text with local fonts, so labels work offline.
      { id: 'road-label', type: 'symbol', ...base, 'source-layer': 'roads', minzoom: 13, layout: { 'symbol-placement': 'line', 'text-field': ['get', 'name'], 'text-font': FONT, 'text-size': 11 }, paint: labelPaint('#6b6256') },
      { id: 'water-label', type: 'symbol', ...base, 'source-layer': 'water', minzoom: 9, filter: ['==', ['geometry-type'], 'Point'], layout: { 'text-field': ['get', 'name'], 'text-font': FONT, 'text-size': 11 }, paint: labelPaint('#3c7391') },
      { id: 'offline-poi', type: 'circle', ...base, 'source-layer': 'pois', minzoom: 12, filter: HIKING_POIS, paint: POI_PAINT },
      { id: 'offline-poi-label', type: 'symbol', ...base, 'source-layer': 'pois', minzoom: 13, filter: HIKING_POIS, layout: { 'text-field': ['get', 'name'], 'text-font': FONT, 'text-size': 11, 'text-anchor': 'top', 'text-offset': [0, 0.7] }, paint: labelPaint('#4a4036') },
      { id: 'place-label', type: 'symbol', ...base, 'source-layer': 'places', layout: { 'text-field': ['get', 'name'], 'text-font': FONT, 'text-size': ['match', ['get', 'kind'], 'country', 16, 'locality', 13, 11] }, paint: labelPaint('#2b332d') },
    ],
  };
}
