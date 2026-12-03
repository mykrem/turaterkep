#!/usr/bin/env python3
"""Extract hiking relations from an OSM PBF file as Overpass-shaped JSON (out geom)."""
from __future__ import annotations

import json
import sys

import osmium


def main(source: str, target: str) -> None:
    relations = []
    way_ids: set[int] = set()
    for relation in osmium.FileProcessor(source, osmium.osm.RELATION).with_filter(
        osmium.filter.TagFilter(("route", "hiking"))
    ):
        members = [member.ref for member in relation.members if member.type == "w"]
        way_ids.update(members)
        relations.append((relation.id, {tag.k: tag.v for tag in relation.tags}, members))

    way_nodes: dict[int, list[int]] = {}
    for way in osmium.FileProcessor(source, osmium.osm.WAY).with_filter(osmium.filter.IdFilter(way_ids)):
        way_nodes[way.id] = [node.ref for node in way.nodes]

    node_ids = {node for nodes in way_nodes.values() for node in nodes}
    locations: dict[int, dict[str, float]] = {}
    for node in osmium.FileProcessor(source, osmium.osm.NODE).with_filter(osmium.filter.IdFilter(node_ids)):
        if node.location.valid():
            locations[node.id] = {"lat": round(node.location.lat, 6), "lon": round(node.location.lon, 6)}

    with open(target, "w", encoding="utf-8") as handle:
        handle.write('{"elements":[')
        for position, (relation_id, tags, members) in enumerate(relations):
            element = {
                "type": "relation", "id": relation_id, "tags": tags,
                "members": [
                    {"type": "way", "ref": way, "geometry": [locations[node] for node in way_nodes[way] if node in locations]}
                    for way in members if way in way_nodes
                ],
            }
            handle.write(("," if position else "") + json.dumps(element, ensure_ascii=False, separators=(",", ":")))
        handle.write("]}")
    print(f"Geofabrik: {len(relations)} túraútvonal-reláció, {len(way_nodes)} vonal")


if __name__ == "__main__":
    if len(sys.argv) != 3:
        raise SystemExit("Usage: extract-hiking-routes.py <input.osm.pbf> <output.json>")
    main(sys.argv[1], sys.argv[2])
