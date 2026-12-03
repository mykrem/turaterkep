export const POI_LABELS: Record<string, string> = {
  peak: 'Csúcs', spring: 'Forrás', cave_entrance: 'Barlang', saddle: 'Nyereg',
  viewpoint: 'Kilátópont', alpine_hut: 'Turistaház', wilderness_hut: 'Kulcsosház', camp_site: 'Kemping',
  picnic_site: 'Pihenőhely', attraction: 'Látnivaló', museum: 'Múzeum', information: 'Turisztikai információ',
  guest_house: 'Vendégház', hotel: 'Szálloda', drinking_water: 'Ivóvíz', shelter: 'Esőház', parking: 'Parkoló',
  restaurant: 'Étterem', cafe: 'Kávézó', pub: 'Kocsma', toilets: 'Mosdó', castle: 'Vár, kastély', ruins: 'Rom',
  monument: 'Emlékmű', memorial: 'Emlékhely', archaeological_site: 'Régészeti lelőhely', bus_stop: 'Buszmegálló',
  station: 'Vasútállomás', halt: 'Vasúti megálló', tower: 'Torony', observation_tower: 'Kilátótorony',
};

const DETAIL_LABELS: [string, string][] = [
  ['opening_hours', 'Nyitvatartás'], ['phone', 'Telefon'], ['operator', 'Üzemeltető'], ['description', 'Leírás'],
];

export function poiKindLabel(kind: string): string {
  return POI_LABELS[kind] ?? kind.replace(/_/g, ' ');
}

/** Builds popup content with textContent only: the values are untrusted OSM text. */
export function poiPopupContent(properties: Record<string, unknown>): HTMLElement {
  const text = (key: string) => properties[key] === undefined || properties[key] === null ? '' : String(properties[key]);
  const root = document.createElement('div');
  root.className = 'poi-popup';
  const add = (tag: string, value: string) => {
    const element = document.createElement(tag);
    element.textContent = value;
    root.append(element);
    return element;
  };
  const link = (label: string, href: string) => {
    const anchor = add('a', label) as HTMLAnchorElement;
    anchor.href = href;
    anchor.target = '_blank';
    anchor.rel = 'noopener noreferrer';
  };
  const kind = poiKindLabel(text('kind') || text('subclass') || text('class'));
  add('b', text('name') || kind);
  if (text('name')) add('small', kind);
  const elevation = text('ele') || text('elevation');
  if (elevation) add('span', 'Magasság: ' + elevation + ' m');
  for (const [key, label] of DETAIL_LABELS) if (text(key)) add('span', label + ': ' + text(key));
  if (/^https?:\/\//i.test(text('website'))) link('Weboldal', text('website'));
  if (text('osm_type') && text('osm_id')) link('OpenStreetMap', `https://www.openstreetmap.org/${text('osm_type')}/${text('osm_id')}`);
  return root;
}
