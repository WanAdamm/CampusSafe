import asyncio
import json
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

import httpx
import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from pydantic import ValidationError

from campussafe.app import OperatorAuth, create_app, process_mqtt, sync_outbox
from campussafe.config import Settings
from campussafe.storage import Store


async def fake_operator_auth(token):
    if token != "operator-token":
        raise HTTPException(401, "Invalid token")
    return "operator@example.test"


@pytest.fixture
def client(tmp_path):
    settings = Settings(
        db_path=str(tmp_path / "gateway.sqlite3"),
        enable_mqtt=False,
    )
    with TestClient(create_app(settings, auth_hook=fake_operator_auth)) as test_client:
        yield test_client


def headers():
    return {"Authorization": "Bearer operator-token"}


def phone_payload():
    return {
        "event_id": str(uuid4()),
        "zone_id": "zone_a",
    }


def test_phone_sos_is_anonymous_and_deduplicates_retries(client):
    payload = phone_payload()
    assert client.post("/api/sos", json={**payload, "drill_code": "x"}).status_code == 422
    assert client.post("/api/sos", json={**payload, "test_id": "volunteer_1"}).status_code == 422
    assert client.post("/api/sos", json=payload).json()["state"] == "received"
    assert client.post("/api/sos", json=payload).json()["id"] == payload["event_id"]
    assert client.get("/api/dashboard").status_code == 401
    incident = client.get("/api/dashboard", headers=headers()).json()["incidents"][0]
    assert incident["id"] == payload["event_id"]
    assert incident["source"] == "phone"
    assert "test_id" not in incident
    assert len(client.app.state.store.list("incident")) == 1


def test_phone_sos_rate_limits_anonymous_submissions_per_ip(client):
    payloads = [phone_payload() for _ in range(10)]
    for payload in payloads:
        assert client.post("/api/sos", json=payload).status_code == 200
    assert client.post("/api/sos", json=phone_payload()).status_code == 429
    assert len(client.app.state.store.list("incident")) == 10
    # A retry of an already-saved event still returns the original receipt.
    assert client.post("/api/sos", json=payloads[0]).status_code == 200
    # Other clients behind the reverse proxy keep their own per-IP allowance.
    other = {"X-Forwarded-For": "203.0.113.9, 100.64.0.1"}
    assert client.post("/api/sos", json=phone_payload(), headers=other).status_code == 200


def test_post_sos_without_pir_and_transition_audit(client):
    commands = []
    client.app.state.mqtt = SimpleNamespace(
        publish=lambda *args, **kwargs: commands.append((args, kwargs)),
        disconnect=lambda: None, loop_stop=lambda: None,
    )
    event = {
        "schema_version": 1,
        "event_id": str(uuid4()),
        "node_id": "post_01",
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "pir_motion": False,
    }
    message = json.dumps(event).encode()
    assert process_mqtt(client.app, "campussafe/sos/post_01", message)
    assert not process_mqtt(client.app, "campussafe/sos/post_01", message)
    assert [json.loads(args[1])["state"] for args, _ in commands] == ["received", "received"]
    assert all(args[0] == "campussafe/command/post_01" and kwargs == {"qos": 1, "retain": False}
               and json.loads(args[1])["incident_id"] == event["event_id"]
               for args, kwargs in commands)
    incident = client.app.state.store.get("incident", event["event_id"])
    assert incident["pir_motion"] is False
    assert client.post(f"/api/incidents/{event['event_id']}/dispatch", headers=headers()).status_code == 409
    for action, state in (
        ("acknowledge", "acknowledged"),
        ("dispatch", "dispatched"),
        ("resolve", "resolved"),
    ):
        response = client.post(f"/api/incidents/{event['event_id']}/{action}", headers=headers())
        assert response.status_code == 200
        assert response.json()["state"] == state
    assert len(client.app.state.store.list("action")) == 3
    assert [json.loads(args[1])["state"] for args, _ in commands] == [
        "received", "received", "acknowledged"
    ]
    assert client.get("/api/dashboard", headers=headers()).json()["incidents"] == []


def test_only_aggregate_metrics_accepted_and_calculated(client):
    app = client.app
    assert client.post("/api/baselines/zone_a", headers=headers(),
                       json={"ble": 10}).status_code == 200
    end = datetime.now(timezone.utc).replace(second=0, microsecond=0)
    zone = client.get("/api/dashboard", headers=headers()).json()["zones"]["zone_a"]
    assert zone["baseline"] is None  # Legacy manual values never drive the index.
    for minute in range(14, -1, -1):
        window = end - timedelta(minutes=minute)
        message = {
            "schema_version": 1, "event_id": str(uuid4()),
            "node_id": "anchor_1", "timestamp": window.isoformat(),
            "zone_id": "zone_a", "window_start": window.isoformat(),
            "wifi_count": None, "ble_count": 2, "wifi_healthy": False, "ble_healthy": True,
        }
        assert process_mqtt(app, "campussafe/metrics/zone_a", json.dumps(message).encode())
    zone = client.get("/api/dashboard", headers=headers()).json()["zones"]["zone_a"]
    assert zone["activity_index"] is None
    assert zone["status"] == "insufficient_data"
    assert zone["experimental_isolation"] is False
    invalid = dict(message, mac_address="AA:BB:CC:DD:EE:FF", event_id=str(uuid4()))
    with pytest.raises(ValidationError):
        process_mqtt(app, "campussafe/metrics/zone_a", json.dumps(invalid).encode())
    assert "AA:BB" not in str(app.state.store.list("metric"))


def test_ble_only_zone_learns_without_manual_input(client):
    window = datetime.now(timezone.utc).replace(second=0, microsecond=0)
    message = {
        "schema_version": 1, "event_id": str(uuid4()),
        "node_id": "post_01", "timestamp": window.isoformat(),
        "zone_id": "zone_c", "window_start": window.isoformat(),
        "wifi_count": None, "ble_count": 3, "wifi_healthy": False, "ble_healthy": True,
    }
    process_mqtt(client.app, "campussafe/metrics/zone_c", json.dumps(message).encode())
    zone = client.get("/api/dashboard", headers=headers()).json()["zones"]["zone_c"]
    assert zone["status"] == "insufficient_data"
    assert zone["activity_index"] is None
    assert not zone["experimental_isolation"]
    assert client.post("/api/baselines/zone_c", headers=headers(), json={"ble": 6}).status_code == 200
    zone = client.get("/api/dashboard", headers=headers()).json()["zones"]["zone_c"]
    assert zone["status"] == "insufficient_data"
    assert zone["activity_index"] is None
    assert zone["latest"]["wifi_count"] is None


def test_legacy_wifi_fields_remain_accepted_but_cannot_change_ble_index(client):
    assert client.post("/api/baselines/zone_a", headers=headers(),
                       json={"wifi": 100, "ble": 10}).status_code == 200
    window = datetime.now(timezone.utc).replace(second=0, microsecond=0)
    message = {
        "schema_version": 1, "event_id": str(uuid4()),
        "node_id": "anchor_1", "timestamp": window.isoformat(),
        "zone_id": "zone_a", "window_start": window.isoformat(),
        "wifi_count": 90, "ble_count": 5, "wifi_healthy": True, "ble_healthy": True,
    }
    assert process_mqtt(client.app, "campussafe/metrics/zone_a", json.dumps(message).encode())
    zone = client.get("/api/dashboard", headers=headers()).json()["zones"]["zone_a"]
    assert zone["activity_index"] is None
    assert zone["history"][-1]["wifi_count"] == 90


def test_outbox_does_not_erase_newer_update(tmp_path):
    store = Store(str(tmp_path / "outbox.sqlite3"))
    try:
        store.put("incident", "incident-1", {"state": "received"})
        old = store.pending()[0]
        store.put("incident", "incident-1", {"state": "acknowledged"})
        store.synced(*old)
        assert len(store.pending()) == 1
        assert store.get("incident", "incident-1")["state"] == "acknowledged"
    finally:
        store.close()


def test_websocket_requires_operator_token(client):
    with client.websocket_connect("/ws/dashboard") as socket:
        socket.send_json({"type": "auth", "access_token": "operator-token"})
        assert socket.receive_json()["data"]["label"] == "CampusSafe operations"


def test_supabase_auth_restricts_operator_and_caches_verified_session():
    async def scenario():
        calls = []

        def reply(request):
            calls.append(request)
            return httpx.Response(200, json={"email": "operator@example.test"})

        settings = Settings(
            supabase_url="https://project.supabase.co",
            supabase_publishable_key="publishable-key",
            operator_emails=("operator@example.test",),
        )
        async with httpx.AsyncClient(transport=httpx.MockTransport(reply)) as http:
            auth = OperatorAuth(settings, http)
            assert await auth("valid-token") == "operator@example.test"
            assert await auth("valid-token") == "operator@example.test"
            assert len(calls) == 1
            assert calls[0].url.path == "/auth/v1/user"

    asyncio.run(scenario())


def test_public_config_and_app_shell_routes(tmp_path):
    settings = Settings(
        db_path=str(tmp_path / "gateway.sqlite3"),
        supabase_url="https://project.supabase.co",
        supabase_publishable_key="publishable-key",
        supabase_secret_key="server-only-secret-key",
        operator_emails=("operator@example.test",),
        enable_mqtt=False,
    )
    with TestClient(create_app(settings, auth_hook=fake_operator_auth)) as app:
        assert app.get("/healthz").json() == {"status": "running", "mode": "live"}
        config = app.get("/api/config")
        assert config.status_code == 200
        payload = config.json()
        assert payload["label"] == "CampusSafe operations"
        assert payload["supabase_url"] == "https://project.supabase.co"
        assert payload["supabase_publishable_key"] == "publishable-key"
        assert payload["operator_login_configured"] is True
        assert payload["cloud_sync_configured"] is True
        assert "drill_code_configured" not in payload
        body = config.text
        assert "server-only-secret-key" not in body
        assert "operator@example.test" not in body

        dashboard = app.get("/")
        assert dashboard.status_code == 200
        assert "DRILL" not in dashboard.text
        assert "not monitored" not in dashboard.text
        assert "prototype" not in dashboard.text
        assert 'id="zone-table"' in dashboard.text
        assert ">BLE<" in dashboard.text
        assert ">Index<" in dashboard.text
        assert "Wi-Fi baseline count" not in dashboard.text
        assert 'id="baseline-dialog"' not in dashboard.text
        assert "same MYT hour on three prior days" in dashboard.text
        assert "/assets/dashboard.v2.js" in dashboard.text
        assert "/assets/dashboard.v2.css" in dashboard.text
        assert 'id="pin-mode-toggle"' in dashboard.text
        assert "no-store" in dashboard.headers["cache-control"]

        phone = app.get("/sos")
        assert phone.status_code == 200
        assert "Send an SOS" in phone.text
        assert "drill_code" not in phone.text
        assert "test_id" not in phone.text
        assert "Test ID" not in phone.text
        assert "DRILL" not in phone.text
        assert "not monitored" not in phone.text
        assert "/manifest.webmanifest" in phone.text

        manifest = app.get("/manifest.webmanifest")
        assert manifest.status_code == 200
        assert manifest.json()["start_url"] == "/sos"
        assert manifest.json()["name"] == "CampusSafe SOS"
        assert "DRILL" not in manifest.text
        assert any(icon.get("purpose") == "maskable" for icon in manifest.json()["icons"])

        worker = app.get("/sw.js")
        assert worker.status_code == 200
        assert "javascript" in worker.headers["content-type"]
        assert worker.headers["service-worker-allowed"] == "/"
        assert "/api/" in worker.text
        assert "campussafe-shell-v3" in worker.text
        assert '"/sos"' in worker.text
        assert "DRILL" not in worker.text
        assert "not monitored" not in worker.text

        assert app.get("/assets/base.css").status_code == 200
        dashboard_js = app.get("/assets/dashboard.v2.js")
        assert dashboard_js.status_code == 200
        assert dashboard_js.headers["cache-control"] == "no-cache"
        assert "DRILL" not in dashboard_js.text
        assert "not monitored" not in dashboard_js.text
        assert app.get("/assets/dashboard.v2.css").status_code == 200
        sos_js = app.get("/assets/sos.js")
        assert sos_js.status_code == 200
        assert "DRILL" not in sos_js.text
        assert "not monitored" not in sos_js.text
        assert "drill_code" not in sos_js.text
        assert "test_id" not in sos_js.text
        assert "/assets/dashboard.js" not in dashboard.text
        icon = app.get("/assets/icons/icon-192.png")
        assert icon.status_code == 200
        assert icon.headers["content-type"] == "image/png"
        assert app.get("/favicon.ico").status_code == 200


def test_snapshot_exposes_history_baselines_expected_nodes_and_pending_count(client):
    snapshot = client.get("/api/dashboard", headers=headers()).json()
    assert snapshot["generated_at"]
    assert snapshot["cloud_sync_pending"] == 0
    assert [node["node_id"] for node in snapshot["nodes"]] == ["anchor_1", "anchor_2", "post_01"]
    assert all(node["fresh"] is False and node["online"] is False for node in snapshot["nodes"])
    assert [node["zone_id"] for node in snapshot["nodes"]] == ["zone_a", "zone_b", "zone_c"]
    for zone_id in ("zone_a", "zone_b", "zone_c"):
        assert snapshot["zones"][zone_id]["baseline"] is None
        assert snapshot["zones"][zone_id]["history"] == []

    assert client.post("/api/baselines/zone_a", headers=headers(),
                       json={"ble": 10}).status_code == 200
    end = datetime.now(timezone.utc).replace(second=0, microsecond=0)
    for minute, ble in ((1, 5), (0, 10)):
        window = end - timedelta(minutes=minute)
        message = {
            "schema_version": 1, "event_id": str(uuid4()),
            "node_id": "anchor_1", "timestamp": window.isoformat(),
            "zone_id": "zone_a", "window_start": window.isoformat(),
            "wifi_count": None, "ble_count": ble, "wifi_healthy": False, "ble_healthy": True,
        }
        assert process_mqtt(client.app, "campussafe/metrics/zone_a", json.dumps(message).encode())
    health = {
        "schema_version": 1, "event_id": str(uuid4()), "node_id": "anchor_1",
        "timestamp": end.isoformat(), "online": True,
    }
    assert process_mqtt(client.app, "campussafe/health/anchor_1", json.dumps(health).encode())

    snapshot = client.get("/api/dashboard", headers=headers()).json()
    zone = snapshot["zones"]["zone_a"]
    assert zone["baseline"] is None
    assert [item["activity_index"] for item in zone["history"]] == [None, None]
    assert [item["wifi_count"] for item in zone["history"]] == [None, None]
    nodes = {node["node_id"]: node for node in snapshot["nodes"]}
    assert nodes["anchor_1"]["fresh"] is True
    assert nodes["anchor_2"]["fresh"] is False
    assert nodes["post_01"]["fresh"] is False
    assert "offline_placeholder" not in nodes["anchor_2"]

    incident = phone_payload()
    assert client.post("/api/sos", json=incident).status_code == 200
    snapshot = client.get("/api/dashboard", headers=headers()).json()
    assert snapshot["cloud_sync_delayed"] is True
    assert snapshot["cloud_sync_pending"] >= 1


def test_device_pins_are_seeded_validated_and_operator_managed(client):
    pins = client.get("/api/dashboard", headers=headers()).json()["pins"]
    assert [pin["node_id"] for pin in pins] == ["anchor_1", "anchor_2", "post_01"]
    assert [pin["zone_id"] for pin in pins] == ["zone_a", "zone_b", "zone_c"]
    assert pins[0]["latitude"] == pytest.approx(5.3558745083700705)
    assert pins[0]["longitude"] == pytest.approx(100.30038758455308)
    assert pins[1]["latitude"] == pytest.approx(5.356242237591961)
    assert pins[1]["longitude"] == pytest.approx(100.30057927038594)
    assert pins[2]["latitude"] == pytest.approx(5.355911641848173)
    assert pins[2]["longitude"] == pytest.approx(100.30033700012709)

    new_point = {"latitude": 5.3574323, "longitude": 100.3035504}
    assert client.put("/api/pins/anchor_1", json=new_point).status_code == 401
    assert client.delete("/api/pins/anchor_1").status_code == 401
    assert client.put("/api/pins/unknown", headers=headers(), json=new_point).status_code == 404
    assert client.delete("/api/pins/unknown", headers=headers()).status_code == 404
    assert client.put("/api/pins/anchor_1", headers=headers(),
                      json={"latitude": 95, "longitude": 100.3}).status_code == 422
    assert client.put("/api/pins/anchor_1", headers=headers(),
                      json={"latitude": True, "longitude": 100.3}).status_code == 422

    outside = client.put("/api/pins/anchor_1", headers=headers(),
                         json={"latitude": 5.35205, "longitude": 100.31099})
    assert outside.status_code == 422
    assert "campus boundary" in outside.json()["detail"].lower()
    unchanged = client.get("/api/dashboard", headers=headers()).json()["pins"][0]
    assert unchanged["latitude"] == pytest.approx(5.3558745083700705)

    moved = client.put("/api/pins/anchor_1", headers=headers(), json=new_point)
    assert moved.status_code == 200
    saved = moved.json()
    assert saved["node_id"] == "anchor_1"
    assert saved["zone_id"] == "zone_a"
    assert saved["latitude"] == pytest.approx(new_point["latitude"])
    assert saved["longitude"] == pytest.approx(new_point["longitude"])
    assert saved["updated_at"]
    assert "updated_by" not in saved
    pins = client.get("/api/dashboard", headers=headers()).json()["pins"]
    assert pins[0]["latitude"] == pytest.approx(new_point["latitude"])
    assert pins[0]["longitude"] == pytest.approx(new_point["longitude"])

    removed = client.delete("/api/pins/anchor_1", headers=headers())
    assert removed.status_code == 200
    assert removed.json() == {"node_id": "anchor_1", "removed": True}
    assert [pin["node_id"] for pin in
            client.get("/api/dashboard", headers=headers()).json()["pins"]] == [
                "anchor_2", "post_01"
            ]
    assert client.delete("/api/pins/anchor_1", headers=headers()).json()["removed"] is False


def test_removed_seed_pin_stays_removed_after_store_reopen(tmp_path):
    path = str(tmp_path / "pins.sqlite3")
    store = Store(path)
    assert store.pending_count() == 0
    assert store.delete("device_pin", "anchor_1") is True
    store.close()

    reopened = Store(path)
    try:
        assert [pin["node_id"] for pin in reopened.snapshot()["pins"]] == [
            "anchor_2", "post_01"
        ]
        assert reopened.pending_count() == 0
    finally:
        reopened.close()


def test_outbox_syncs_aggregates_to_supabase_without_identifiers():
    async def scenario():
        store = Store(":memory:")
        store.put("metric", "zone_a:window", {"wifi_count": None, "ble_count": 2})
        requests = []

        def reply(request):
            requests.append(json.loads(request.content))
            return httpx.Response(201)

        settings = Settings(supabase_url="https://project.supabase.co",
                            supabase_secret_key="test-service-key")
        async with httpx.AsyncClient(transport=httpx.MockTransport(reply)) as http:
            app = SimpleNamespace(state=SimpleNamespace(store=store, http=http))
            task = asyncio.create_task(sync_outbox(app, settings))
            await asyncio.sleep(0.05)
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
        assert requests[0]["kind"] == "metric"
        assert requests[0]["data"] == {"wifi_count": None, "ble_count": 2}
        assert not store.pending()
        store.close()

    asyncio.run(scenario())

def test_store_uses_in_memory_temp_files_and_service_isolates_tmp(tmp_path):
    store = Store(str(tmp_path / "gateway.sqlite3"))
    assert store.db.execute("PRAGMA temp_store").fetchone()[0] == 2
    store.close()
    unit = (Path(__file__).resolve().parents[1] / "deploy" / "campussafe.service").read_text()
    assert "ProtectSystem=strict" in unit
    assert "PrivateTmp=true" in unit
