from app.main import route_geojson


def test_route_geojson_keeps_hiking_metadata_and_marks_verified_routes(monkeypatch):
    monkeypatch.setattr(
        "app.main.official_registry",
        lambda: {
            "1001": {
                "relation_id": 1001,
                "name": "Verified trail",
                "source": "https://example.org/trail",
                "verified_at": "2026-12-02",
            }
        },
    )
    osm = {
        "elements": [
            {
                "type": "relation",
                "id": 1001,
                "tags": {"name": "Verified trail", "route": "hiking", "ref": "VT-1"},
                "members": [
                    {
                        "type": "way",
                        "ref": 2001,
                        "geometry": [{"lon": 18.0, "lat": 47.0}, {"lon": 18.1, "lat": 47.1}],
                    }
                ],
            },
            {
                "type": "relation",
                "id": 1002,
                "tags": {"name": "Community trail", "route": "hiking"},
                "members": [
                    {
                        "type": "way",
                        "ref": 2002,
                        "geometry": [{"lon": 19.0, "lat": 48.0}, {"lon": 19.1, "lat": 48.1}],
                    }
                ],
            },
        ]
    }

    result = route_geojson(osm)

    assert result["type"] == "FeatureCollection"
    assert len(result["features"]) == 2
    verified, community = result["features"]
    assert verified["properties"]["official"] is True
    assert verified["properties"]["official_source"] == "https://example.org/trail"
    assert verified["properties"]["official_verified_at"] == "2026-12-02"
    assert verified["geometry"]["type"] == "MultiLineString"
    assert verified["geometry"]["coordinates"] == [[[18.0, 47.0], [18.1, 47.1]]]
    assert community["properties"]["official"] is False
    assert community["properties"]["name"] == "Community trail"


def test_route_geojson_skips_members_without_line_geometry(monkeypatch):
    monkeypatch.setattr("app.main.official_registry", lambda: {})
    result = route_geojson({
        "elements": [{
            "type": "relation",
            "id": 200,
            "tags": {"name": "Incomplete"},
            "members": [{"type": "way", "ref": 201, "geometry": [{"lon": 1, "lat": 2}]}],
        }]
    })
    assert result["features"] == []



def test_route_geojson_groups_multiple_way_members_into_one_relation_feature(monkeypatch):
    monkeypatch.setattr("app.main.official_registry", lambda: {})
    result = route_geojson({
        "elements": [{
            "type": "relation",
            "id": 300,
            "tags": {"name": "Multi-part trail"},
            "members": [
                {"type": "way", "ref": 301, "geometry": [{"lon": 1, "lat": 2}, {"lon": 2, "lat": 3}]},
                {"type": "way", "ref": 302, "geometry": [{"lon": 3, "lat": 4}, {"lon": 4, "lat": 5}]},
            ],
        }]
    })
    assert len(result["features"]) == 1
    feature = result["features"][0]
    assert feature["id"] == "300"
    assert feature["geometry"]["type"] == "MultiLineString"
    assert feature["geometry"]["coordinates"] == [
        [[1, 2], [2, 3]],
        [[3, 4], [4, 5]],
    ]
