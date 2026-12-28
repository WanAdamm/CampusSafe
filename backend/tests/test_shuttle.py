import asyncio
import json
from datetime import datetime, timedelta, timezone

import httpx
from fastapi import HTTPException
from fastapi.testclient import TestClient

from campussafe.app import create_app
from campussafe.config import Settings
from campussafe.shuttle import (
    NimBusFeed,
    ShuttleFeed,
    normalize_nimbus_message,
    normalize_shuttle_feed,
)


async def fake_operator_auth(token):
    if token != "operator-token":
        raise HTTPException(401, "Invalid token")
    return "operator@example.test"


def headers():
    return {"Authorization": "Bearer operator-token"}


def test_normalizes_approved_feed_and_maps_nimbus_route_ids():
    now = datetime(2026, 12, 28, 5, 0, tzinfo=timezone.utc)
    fix_ms = int((now - timedelta(seconds=25)).timestamp() * 1000)
    payload = {
        "fetchedAt": int(now.timestamp() * 1000),
        "buses": [
            {"id": "bus-1", "routeId": "A", "lat": 5.357, "lng": 100.303, "heading": 370, "fixAt": fix_ms},
            {"id": "bus-2", "routeId": 119731, "latitude": 5.356, "longitude": 100.301,
             "fix_at": (now - timedelta(seconds=30)).isoformat()},
            {"id": "bus-3", "routeId": "T310", "lat": 5.355, "lng": 100.30, "fixAt": fix_ms},
            {"id": "unknown-route", "routeId": "Z", "lat": 5.356, "lng": 100.30, "fixAt": fix_ms},
            {"id": "bad-lat", "routeId": "A", "lat": 95, "lng": 100.30, "fixAt": fix_ms},
            {"id": "bad-lng", "routeId": "C", "lat": 5.356, "lng": "100.30", "fixAt": fix_ms},
            "not-an-object",
        ],
    }
    fetched_at, buses = normalize_shuttle_feed(payload, received_at=now)
    assert fetched_at == now.isoformat()
    assert [(bus["route_id"], bus["id"]) for bus in buses] == [
        ("A", "bus-1"), ("B", "bus-2"), ("T310", "bus-3"),
    ]
    assert buses[0]["heading"] == 10.0
    assert buses[0]["fix_at"] == (now - timedelta(seconds=25)).isoformat()
    assert buses[1]["latitude"] == 5.356
    assert buses[1]["longitude"] == 100.301
    assert buses[2]["heading"] is None


def test_accepts_rapid_fixes_shape_and_rejects_invalid_payloads():
    now = datetime(2026, 12, 28, 5, 0, tzinfo=timezone.utc)
    payload = {
        "fetchedAt": int(now.timestamp() * 1000),
        "fixes": [
            {"busId": "rapid-1", "routeId": "T310", "lng": 100.295, "lat": 5.356,
             "heading": 45, "speed": 12, "fixAt": int(now.timestamp() * 1000) - 5000},
        ],
    }
    _, buses = normalize_shuttle_feed(payload, received_at=now)
    assert len(buses) == 1
    assert buses[0]["route_id"] == "T310"
    assert buses[0]["id"] == "rapid-1"
    assert buses[0]["heading"] == 45.0
    # A missing id gets a route-local fallback rather than leaking index details.
    _, fallback = normalize_shuttle_feed(
        {"buses": [{"routeId": "A", "lat": 5.356, "lng": 100.30}]}, received_at=now
    )
    assert fallback[0]["id"] == "A-0"
    assert fallback[0]["fix_at"] == now.isoformat()
    for bad in (None, {}, {"buses": "nope"}, {"fixes": {}}):
        try:
            normalize_shuttle_feed(bad, received_at=now)
        except ValueError:
            pass
        else:
            raise AssertionError(f"payload should be rejected: {bad!r}")


def test_poller_uses_approved_url_token_and_keeps_last_positions_on_failure():
    now = datetime(2026, 12, 28, 5, 0, tzinfo=timezone.utc)
    response_payload = {
        "fetchedAt": int(now.timestamp() * 1000),
        "buses": [
            {"id": "bus-1", "routeId": "A", "lat": 5.357, "lng": 100.303,
             "fixAt": int(now.timestamp() * 1000)},
        ],
    }
    calls = []
    mode = {"fail": False}

    def handler(request):
        calls.append(request)
        if mode["fail"]:
            return httpx.Response(503, json={"error": "down"})
        return httpx.Response(200, json=response_payload)

    async def scenario():
        feed = ShuttleFeed(
            url="https://feed.example/approved",
            token="feed-secret-token",
            source="Approved test feed",
            poll_seconds=5,
        )
        assert feed.poll_seconds == 10  # bounded below
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
            assert await feed.poll(http, now=now) is True
            assert calls[0].url == "https://feed.example/approved"
            assert calls[0].headers["Authorization"] == "Bearer feed-secret-token"
            snap = feed.snapshot()
            assert snap["status"] == "ok"
            assert snap["fetched_at"] == now.isoformat()
            assert snap["buses"][0]["route_id"] == "A"
            assert "feed-secret-token" not in json.dumps(snap)
            assert "feed.example" not in json.dumps(snap)

            # Unchanged poll does not trigger a WebSocket broadcast.
            assert await feed.poll(http, now=now) is False

            mode["fail"] = True
            assert await feed.poll(http, now=now) is True
            failed = feed.snapshot()
            assert failed["status"] == "unavailable"
            assert failed["buses"] == snap["buses"]
            assert failed["fetched_at"] == snap["fetched_at"]
            # Repeated failures do not spam updates.
            assert await feed.poll(http, now=now) is False

            mode["fail"] = False
            assert await feed.poll(http, now=now) is True
            assert feed.snapshot()["status"] == "ok"

        unconfigured = ShuttleFeed()
        assert unconfigured.snapshot()["status"] == "unconfigured"
        assert await unconfigured.poll(http) is False

    asyncio.run(scenario())


def test_dashboard_exposes_unconfigured_and_configured_shuttle_state(tmp_path):
    settings = Settings(
        db_path=str(tmp_path / "gateway.sqlite3"),
        drill_code="example-drill-code",
        drill_code_expires=datetime.now(timezone.utc) + timedelta(hours=1),
        enable_mqtt=False,
    )
    app = create_app(settings, auth_hook=fake_operator_auth)
    with TestClient(app) as client:
        config = client.get("/api/config").json()
        assert config["shuttle_feed_configured"] is False
        snapshot = client.get("/api/dashboard", headers=headers()).json()
        shuttles = snapshot["shuttles"]
        assert shuttles["status"] == "unconfigured"
        assert shuttles["buses"] == []
        assert shuttles["fetched_at"] is None
        assert shuttles["live_after_seconds"] == 60
        assert shuttles["hide_after_seconds"] == 300

        assets = client.get("/assets/usm-shuttle-routes.json")
        assert assets.status_code == 200
        assert {route["route_id"] for route in assets.json()["routes"]} == {
            "A", "B", "C", "D", "E", "T310",
        }

        # Simulate one approved poll without contacting any network service.
        feed = client.app.state.shuttles
        feed.url = "https://feed.example/approved"
        feed.token = "feed-secret-token"
        feed.source = "Approved test feed"
        now = datetime.now(timezone.utc).replace(microsecond=0)
        payload = {
            "fetchedAt": int(now.timestamp() * 1000),
            "buses": [
                {"id": "bus-1", "routeId": "119730", "lat": 5.357, "lng": 100.303,
                 "heading": 90, "fixAt": int(now.timestamp() * 1000)},
            ],
        }

        def handler(request):
            assert request.headers["Authorization"] == "Bearer feed-secret-token"
            return httpx.Response(200, json=payload)

        async def poll_once():
            async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
                assert await feed.poll(http, now=now) is True

        asyncio.run(poll_once())
        snapshot = client.get("/api/dashboard", headers=headers()).json()
        shuttles = snapshot["shuttles"]
        assert shuttles["status"] == "ok"
        assert shuttles["source"] == "Approved test feed"
        assert shuttles["buses"] == [{
            "id": "bus-1", "route_id": "A", "latitude": 5.357, "longitude": 100.303,
            "heading": 90.0, "fix_at": now.isoformat(),
        }]
        serialized = json.dumps(snapshot)
        assert "feed-secret-token" not in serialized
        assert "feed.example" not in serialized

        with client.websocket_connect("/ws/dashboard") as socket:
            socket.send_json({"type": "auth", "access_token": "operator-token"})
            event = socket.receive_json()
            assert event["data"]["shuttles"]["status"] == "ok"
            assert event["data"]["shuttles"]["buses"][0]["route_id"] == "A"


def test_normalizes_nimbus_locator_messages_and_maps_routes():
    now = datetime(2026, 12, 28, 5, 0, tzinfo=timezone.utc)
    payload = {
        "id": 600931231,
        "msg": {
            "pos": {"x": 100.3009, "y": 5.357, "c": 359.5, "s": 27},
            "t": int(now.timestamp()),
            "r": 119730,
        },
    }
    bus = normalize_nimbus_message("nimbus/locator/abc/600931231", payload)
    assert bus == {
        "id": "600931231",
        "route_id": "A",
        "latitude": 5.357,
        "longitude": 100.3009,
        "heading": 359.5,
        "fix_at": now.isoformat(),
    }

    raw = json.dumps({
        "msg": {
            "pos": {"x": 100.30, "y": 5.356, "c": 241},
            "t": int(now.timestamp()),
            "r": 119734,
        },
    }).encode()
    missing_id = normalize_nimbus_message("nimbus/locator/abc/600957104", raw)
    assert missing_id is not None
    assert missing_id["id"] == "600957104"
    assert missing_id["route_id"] == "E"
    assert missing_id["heading"] == 241.0

    def valid(**updates):
        message = {
            "pos": {"x": 100.30, "y": 5.356},
            "t": int(now.timestamp()),
            "r": 119731,
        }
        message.update(updates)
        return {"id": 600931248, "msg": message}

    assert normalize_nimbus_message("nimbus/locator/abc/600931248", {"id": 4000001, "msg": valid()["msg"]}) is None
    assert normalize_nimbus_message("nimbus/locator/abc/600931248", valid(r=999)) is None
    assert normalize_nimbus_message("nimbus/locator/abc/600931248", valid(pos={"x": 100.30, "y": 95})) is None
    assert normalize_nimbus_message("nimbus/locator/abc/600931248", valid(t=None)) is None
    assert normalize_nimbus_message("nimbus/locator/abc/600931248", b"not json") is None
    assert normalize_nimbus_message("nimbus/locator/abc/not-a-bus", {"msg": valid()["msg"]}) is None


def test_nimbus_feed_tracks_positions_and_never_exposes_secrets():
    now = datetime(2026, 12, 28, 5, 0, tzinfo=timezone.utc)
    feed = NimBusFeed(
        broker_url="wss://broker.example:443",
        topic="nimbus/locator/abc/#",
        username="user-secret",
        password="pass-secret",
        source="NimBus locator",
    )
    assert feed.configured is True
    assert feed.snapshot()["status"] == "unavailable"
    assert feed.snapshot()["buses"] == []
    assert feed.mark_connected() is True
    assert feed.mark_connected() is False

    def message(bus_id, route, seconds_ago, *, x=100.3009, y=5.357):
        return (
            f"nimbus/locator/abc/{bus_id}",
            json.dumps({
                "id": bus_id,
                "msg": {
                    "pos": {"x": x, "y": y, "c": 90, "s": 20},
                    "t": int((now - timedelta(seconds=seconds_ago)).timestamp()),
                    "r": route,
                },
            }),
        )

    assert feed.ingest(*message(600931231, 119730, 5), now=now) is True
    assert feed.ingest(*message(600931231, 119730, 2, x=100.301), now=now) is True
    assert feed.ingest(*message(600931231, 119730, 10), now=now) is False
    assert feed.ingest(*message(600931248, 119731, 1), now=now) is True
    assert feed.ingest(*message(600931208, 119731, 301), now=now) is False
    assert feed.ingest(*message(600931212, 119731, -120), now=now) is False
    assert feed.ingest("nimbus/locator/abc/600931232", b"not-json", now=now) is False

    snap = feed.snapshot()
    assert snap["status"] == "ok"
    assert snap["source"] == "NimBus locator"
    assert snap["fetched_at"] == (now - timedelta(seconds=1)).isoformat()
    assert [(bus["route_id"], bus["id"]) for bus in snap["buses"]] == [
        ("A", "600931231"), ("B", "600931248"),
    ]
    assert snap["buses"][0]["longitude"] == 100.301
    serialized = json.dumps(snap)
    assert "user-secret" not in serialized
    assert "pass-secret" not in serialized
    assert "broker.example" not in serialized

    assert feed.mark_disconnected() is True
    failed = feed.snapshot()
    assert failed["status"] == "unavailable"
    assert failed["buses"] == snap["buses"]

    assert NimBusFeed().configured is False
    assert NimBusFeed().snapshot()["status"] == "unconfigured"


def test_app_uses_nimbus_feed_when_configured_without_connecting(monkeypatch, tmp_path):
    starts = []
    monkeypatch.setattr(NimBusFeed, "start", lambda self: starts.append(self) or True)
    monkeypatch.setattr(NimBusFeed, "stop", lambda self: None)
    settings = Settings(
        db_path=str(tmp_path / "gateway.sqlite3"),
        drill_code="example-drill-code",
        drill_code_expires=datetime.now(timezone.utc) + timedelta(hours=1),
        enable_mqtt=False,
        shuttle_feed_source="NimBus locator (USM routes A-E)",
        shuttle_nimbus_broker_url="wss://broker.example:443",
        shuttle_nimbus_topic="nimbus/locator/abc/#",
        shuttle_nimbus_username="user-secret",
        shuttle_nimbus_password="pass-secret",
    )
    app = create_app(settings, auth_hook=fake_operator_auth)
    with TestClient(app) as client:
        assert client.get("/api/config").json()["shuttle_feed_configured"] is True
        snapshot = client.get("/api/dashboard", headers=headers()).json()
        assert snapshot["shuttles"]["status"] == "unavailable"
        assert snapshot["shuttles"]["source"] == "NimBus locator (USM routes A-E)"
        feed = client.app.state.shuttles
        assert isinstance(feed, NimBusFeed)
        assert starts == [feed]
        now = datetime.now(timezone.utc).replace(microsecond=0)
        topic = "nimbus/locator/abc/600931231"
        payload = json.dumps({
            "id": 600931231,
            "msg": {"pos": {"x": 100.3009, "y": 5.357, "c": 90},
                    "t": int(now.timestamp()), "r": 119730},
        })
        assert feed.mark_connected() is True
        assert feed.ingest(topic, payload, now=now) is True
        snapshot = client.get("/api/dashboard", headers=headers()).json()
        assert snapshot["shuttles"]["status"] == "ok"
        assert snapshot["shuttles"]["buses"][0]["route_id"] == "A"
        serialized = json.dumps(snapshot)
        assert "user-secret" not in serialized
        assert "pass-secret" not in serialized
        assert "broker.example" not in serialized


def test_shuttle_settings_load_from_environment(monkeypatch):
    monkeypatch.setenv("CAMPUSSAFE_SHUTTLE_FEED_URL", "https://feed.example/approved")
    monkeypatch.setenv("CAMPUSSAFE_SHUTTLE_FEED_TOKEN", "token-value")
    monkeypatch.setenv("CAMPUSSAFE_SHUTTLE_FEED_SOURCE", "Campus operations feed")
    monkeypatch.setenv("CAMPUSSAFE_SHUTTLE_POLL_SECONDS", "30")
    monkeypatch.setenv("CAMPUSSAFE_SHUTTLE_NIMBUS_BROKER_URL", "")
    monkeypatch.setenv("CAMPUSSAFE_SHUTTLE_NIMBUS_TOPIC", "")
    settings = Settings.from_env()
    assert settings.shuttle_feed_url == "https://feed.example/approved"
    assert settings.shuttle_feed_token == "token-value"
    assert settings.shuttle_feed_source == "Campus operations feed"
    assert settings.shuttle_poll_seconds == 30
    assert settings.shuttle_configured is True

    monkeypatch.setenv("CAMPUSSAFE_SHUTTLE_FEED_URL", "")
    monkeypatch.setenv("CAMPUSSAFE_SHUTTLE_NIMBUS_BROKER_URL", "wss://broker.example:443")
    monkeypatch.setenv("CAMPUSSAFE_SHUTTLE_NIMBUS_TOPIC", "nimbus/locator/abc/#")
    monkeypatch.setenv("CAMPUSSAFE_SHUTTLE_NIMBUS_USERNAME", "user-value")
    monkeypatch.setenv("CAMPUSSAFE_SHUTTLE_NIMBUS_PASSWORD", "pass-value")
    nimbus = Settings.from_env()
    assert nimbus.shuttle_nimbus_broker_url == "wss://broker.example:443"
    assert nimbus.shuttle_nimbus_topic == "nimbus/locator/abc/#"
    assert nimbus.shuttle_nimbus_username == "user-value"
    assert nimbus.shuttle_nimbus_password == "pass-value"
    assert nimbus.shuttle_configured is True
