import { useEffect, useRef, useState } from 'react';
import maplibregl, { Map as MapLibreMap } from 'maplibre-gl';

type RouteFeature = GeoJSON.Feature<GeoJSON.LineString | GeoJSON.MultiLineString>;
const OVERPASS = 'https://overpass-api.de/api/interpreter';

export default function App() {
  const mapNode = useRef<HTMLDivElement>(null);
  const mapRef = useRef<MapLibreMap | null>(null);
  const [routesVisible, setRoutesVisible] = useState(true);
  const [officialVisible, setOfficialVisible] = useState(true);
  const [status, setStatus] = useState('Térkép betöltése…');
  const [panel, setPanel] = useState<'layers' | 'offline' | null>(null);

  useEffect(() => {
    if (!mapNode.current || mapRef.current) return;
    const map = new maplibregl.Map({
      container: mapNode.current,
      center: [19.04, 47.5],
      zoom: 6,
      minZoom: 3,
      style: {
        version: 8,
        sources: {
          osm: { type: 'raster', tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'], tileSize: 256, attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> közreműködők' }
        },
        layers: [{ id: 'osm', type: 'raster', source: 'osm' }]
      }
    });
    mapRef.current = map;
    map.addControl(new maplibregl.NavigationControl(), 'top-right');
    map.addControl(new maplibregl.ScaleControl({ unit: 'metric' }), 'bottom-left');
    map.on('load', () => {
      map.addSource('hiking-routes', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
      map.addLayer({ id: 'hiking-routes-line', type: 'line', source: 'hiking-routes', paint: { 'line-color': '#647b65', 'line-width': 2.5, 'line-opacity': 0.9 } });
      map.addLayer({ id: 'official-routes-line', type: 'line', source: 'hiking-routes', filter: ['==', ['get', 'official'], true], paint: { 'line-color': '#e27b36', 'line-width': 4, 'line-opacity': 1 } });
      setStatus('Online térkép • Magyarország');
    });
    return () => { map.remove(); mapRef.current = null; };
  }, []);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const update = () => {
      if (map.getLayer('hiking-routes-line')) map.setLayoutProperty('hiking-routes-line', 'visibility', routesVisible ? 'visible' : 'none');
      if (map.getLayer('official-routes-line')) map.setLayoutProperty('official-routes-line', 'visibility', officialVisible ? 'visible' : 'none');
    };
    map.on('load', update);
    update();
    return () => { map.off('load', update); };
  }, [routesVisible, officialVisible]);

  async function loadRoutes() {
    const map = mapRef.current;
    if (!map) return;
    const b = map.getBounds();
    const bbox = [b.getSouth(), b.getWest(), b.getNorth(), b.getEast()].join(',');
    const query = `[out:json][timeout:25];relation["route"="hiking"](${bbox});out geom;`;
    setStatus('Túraútvonalak lekérése…');
    try {
      const response = await fetch(OVERPASS, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' }, body: 'data=' + encodeURIComponent(query) });
      if (!response.ok) throw new Error('Overpass HTTP ' + response.status);
      const data = await response.json();
      const features: RouteFeature[] = [];
      for (const rel of data.elements ?? []) {
        const coords = (rel.members ?? []).filter((m: any) => m.type === 'way' && m.geometry?.length > 1).map((m: any) => m.geometry.map((p: any) => [p.lon, p.lat]));
        for (const line of coords) {
          features.push({ type: 'Feature', properties: { id: rel.id, name: rel.tags?.name ?? 'Névtelen útvonal', ref: rel.tags?.ref ?? '', network: rel.tags?.network ?? '', official: false }, geometry: { type: 'LineString', coordinates: line } });
        }
      }
      const source = map.getSource('hiking-routes') as maplibregl.GeoJSONSource | undefined;
      source?.setData({ type: 'FeatureCollection', features });
      setStatus(`Betöltve: ${features.length} útvonalszakasz • OSM`);
    } catch (error) {
      setStatus('Az útvonalak most nem érhetők el. ' + (error instanceof Error ? error.message : ''));
    }
  }

  return <main className="app-shell">
    <header className="topbar">
      <a className="brand" href="/" aria-label="Túratérkép főoldal"><span className="brand-mark">⌁</span><span>TÚRATÉRKÉP<small>EURÓPAI ÚTVONALTERVEZŐ</small></span></a>
      <div className="header-actions">
        <button className="icon-button" onClick={() => setPanel(panel === 'layers' ? null : 'layers')} aria-label="Rétegek">☷</button>
        <button className="offline-button" onClick={() => setPanel(panel === 'offline' ? null : 'offline')}>↓ <span>Offline térképek</span></button>
      </div>
    </header>
    <section className="map-wrap"><div ref={mapNode} className="map" />
      <div className="map-search"><span>⌕</span><input aria-label="Hely keresése" placeholder="Hely, hegy vagy útvonal keresése" /></div>
      <button className="locate" title="Saját pozíció" onClick={() => navigator.geolocation?.getCurrentPosition(p => mapRef.current?.flyTo({ center: [p.coords.longitude, p.coords.latitude], zoom: 14 }), () => setStatus('A helymeghatározás nem engedélyezett.'))}>◎</button>
      {panel && <aside className="side-panel"><div className="panel-heading"><strong>{panel === 'layers' ? 'Térképrétegek' : 'Offline térképek'}</strong><button onClick={() => setPanel(null)}>×</button></div>
        {panel === 'layers' ? <div className="panel-content">
          <label className="toggle-row"><span><b>Túraútvonalak</b><small>OSM route=hiking relációk</small></span><input type="checkbox" checked={routesVisible} onChange={e => setRoutesVisible(e.target.checked)} /></label>
          <label className="toggle-row"><span><b>Hivatalos útvonalak</b><small>Ellenőrzött, forrással igazolt útvonalak</small></span><input type="checkbox" checked={officialVisible} onChange={e => setOfficialVisible(e.target.checked)} /></label>
          <button className="primary-button" onClick={loadRoutes}>Útvonalak betöltése ezen a területen</button>
          <p className="note">A jelenlegi adatbetöltés OSM túraútvonal-relációkat jelenít meg. Hivatalos státuszt még nem állít automatikusan; a hitelesített útvonal-nyilvántartás későbbi mérföldkő.</p>
        </div> : <div className="panel-content">
          <div className="offline-icon">⇩</div><b>Országcsomagok</b>
          <p>Az országonként letölthető offline térképek kezelője fejlesztés alatt áll.</p>
          <p className="note">A teljes országos csomag saját, OSM-kivonatból előállított vektoros térképadatot igényel. A nyilvános OSM csempeszerver nem használható országok tömeges letöltésére.</p>
          <div className="progress-track"><span /></div><small>Letölthető országok: még nincs csomag</small>
        </div>}
      </aside>}
    </section>
    <footer className="statusbar"><span className="status-dot" />{status}<span className="status-right">OpenStreetMap adatok</span></footer>
  </main>;
}