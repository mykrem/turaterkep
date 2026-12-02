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


def test_full_route_endpoint_returns_complete_relation_geometry(monkeypatch):
    from fastapi.testclient import TestClient
    from app import main

    osm_payload = {
        "elements": [{
            "type": "relation",
            "id": 987654,
            "tags": {"name": "Complete route", "route": "hiking"},
            "members": [
                {"type": "way", "ref": 1, "geometry": [
                    {"lon": 18.0, "lat": 47.0}, {"lon": 18.1, "lat": 47.1},
                ]},
                {"type": "way", "ref": 2, "geometry": [
                    {"lon": 18.2, "lat": 47.2}, {"lon": 18.3, "lat": 47.3},
                ]},
            ],
        }],
    }

    class FakeResponse:
        def raise_for_status(self):
            return None

        def json(self):
            return osm_payload

    class FakeClient:
        def __init__(self, *args, **kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return False

        async def post(self, url, data):
            assert "relation(987654)" in data["data"]
            return FakeResponse()

    monkeypatch.setattr(main.httpx, "AsyncClient", FakeClient)
    monkeypatch.setattr(main, "official_registry", lambda: {})

    response = TestClient(main.app).get("/api/routes/987654")

    assert response.status_code == 200
    feature = response.json()["features"][0]
    assert feature["id"] == "987654"
    assert feature["geometry"]["type"] == "MultiLineString"
    assert len(feature["geometry"]["coordinates"]) == 2
    assert feature["geometry"]["coordinates"][1][-1] == [18.3, 47.3]


def test_full_route_endpoint_rejects_non_positive_relation_id():
    from fastapi.testclient import TestClient
    from app.main import app

    response = TestClient(app).get("/api/routes/0")

    assert response.status_code == 400



def test_route_cache_evicts_least_recently_used_entry(monkeypatch):
    from app import main

    main._cache.clear()
    monkeypatch.setattr(main, "CACHE_TTL", 60)
    monkeypatch.setattr(main, "CACHE_MAX_ENTRIES", 2)

    main._store_cached_routes("first", {"name": "first"}, 0)
    main._store_cached_routes("second", {"name": "second"}, 1)
    assert main._get_cached_routes("first", 2) == {"name": "first"}

    main._store_cached_routes("third", {"name": "third"}, 3)

    assert "first" in main._cache
    assert "second" not in main._cache
    assert main._get_cached_routes("third", 4) == {"name": "third"}


def test_route_cache_discards_expired_entries(monkeypatch):
    from app import main

    main._cache.clear()
    monkeypatch.setattr(main, "CACHE_TTL", 5)
    monkeypatch.setattr(main, "CACHE_MAX_ENTRIES", 3)

    main._store_cached_routes("expired", {"name": "old"}, 0)
    assert main._get_cached_routes("expired", 5) is None
    assert "expired" not in main._cache


def test_route_cache_removes_expired_entries_before_capacity_eviction(monkeypatch):
    from app import main

    main._cache.clear()
    monkeypatch.setattr(main, "CACHE_TTL", 5)
    monkeypatch.setattr(main, "CACHE_MAX_ENTRIES", 2)

    main._store_cached_routes("expired", {"name": "old"}, 0)
    main._store_cached_routes("active", {"name": "current"}, 4)
    main._store_cached_routes("new", {"name": "new"}, 6)

    assert "expired" not in main._cache
    assert "active" in main._cache
    assert "new" in main._cache



def test_route_cache_keeps_nearby_viewports_separate(monkeypatch):
    from app import main

    main._cache.clear()
    monkeypatch.setattr(main, "CACHE_TTL", 60)
    monkeypatch.setattr(main, "CACHE_MAX_ENTRIES", 10)

    first_bounds = (47.12341, 18.12341, 47.22341, 18.22341)
    nearby_bounds = (47.12349, 18.12349, 47.22349, 18.22349)
    first_key = ":".join(repr(value) for value in first_bounds)
    nearby_key = ":".join(repr(value) for value in nearby_bounds)

    main._store_cached_routes(first_key, {"viewport": "first"}, 0)

    assert first_key != nearby_key
    assert main._get_cached_routes(nearby_key, 1) is None
    assert main._get_cached_routes(first_key, 1) == {"viewport": "first"}



def test_overpass_concurrency_limit_is_positive_and_configured():
    from app import main

    assert main.OVERPASS_MAX_CONCURRENT_REQUESTS >= 1
    assert main._overpass_semaphore._value == main.OVERPASS_MAX_CONCURRENT_REQUESTS
