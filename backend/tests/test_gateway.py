import asyncio
import json
from datetime import datetime, timedelta, timezone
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
        drill_code="example-drill-code",
        drill_code_expires=datetime.now(timezone.utc) + timedelta(hours=1),
        enable_mqtt=False,
    )
    with TestClient(create_app(settings, auth_hook=fake_operator_auth)) as test_client:
        yield test_client


def headers():
    return {"Authorization": "Bearer operator-token"}


def phone_payload():
    return {
        "event_id": str(uuid4()),
        "drill_code": "example-drill-code",
        "test_id": "volunteer_1",
        "zone_id": "zone_a",
    }


def test_phone_sos_deduplicates_and_requires_valid_drill_code(client):
    payload = phone_payload()
    assert client.post("/api/sos", json={**payload, "drill_code": "wrong"}).status_code == 403
    assert client.post("/api/sos", json=payload).json()["state"] == "received"
    assert client.post("/api/sos", json=payload).json()["id"] == payload["event_id"]
    assert client.get("/api/dashboard").status_code == 401
    assert client.get("/api/dashboard", headers=headers()).json()["incidents"][0]["test_id"] == "volunteer_1"
    assert len(client.app.state.store.list("incident")) == 1


def test_post_sos_without_pir_and_transition_audit(client):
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
    assert client.get("/api/dashboard", headers=headers()).json()["incidents"] == []


def test_only_aggregate_metrics_accepted_and_calculated(client):
    app = client.app
    assert client.post("/api/baselines/zone_a", headers=headers(),
                       json={"wifi": 20, "ble": 10}).status_code == 200
    end = datetime.now(timezone.utc).replace(second=0, microsecond=0)
    for minute in range(14, -1, -1):
        window = end - timedelta(minutes=minute)
        message = {
            "schema_version": 1, "event_id": str(uuid4()),
            "node_id": "anchor_1", "timestamp": window.isoformat(),
            "zone_id": "zone_a", "window_start": window.isoformat(),
            "wifi_count": 5, "ble_count": 2, "wifi_healthy": True, "ble_healthy": True,
        }
        assert process_mqtt(app, "campussafe/metrics/zone_a", json.dumps(message).encode())
    zone = client.get("/api/dashboard", headers=headers()).json()["zones"]["zone_a"]
    assert zone["activity_index"] == 22.5
    assert zone["experimental_isolation"] is True
    invalid = dict(message, mac_address="AA:BB:CC:DD:EE:FF", event_id=str(uuid4()))
    with pytest.raises(ValidationError):
        process_mqtt(app, "campussafe/metrics/zone_a", json.dumps(invalid).encode())
    assert "AA:BB" not in str(app.state.store.list("metric"))


def test_partial_zone_is_not_averaged_with_zero(client):
    window = datetime.now(timezone.utc).replace(second=0, microsecond=0)
    message = {
        "schema_version": 1, "event_id": str(uuid4()),
        "node_id": "post_01", "timestamp": window.isoformat(),
        "zone_id": "zone_c", "window_start": window.isoformat(),
        "wifi_count": None, "ble_count": 3, "wifi_healthy": False, "ble_healthy": True,
    }
    process_mqtt(client.app, "campussafe/metrics/zone_c", json.dumps(message).encode())
    zone = client.get("/api/dashboard", headers=headers()).json()["zones"]["zone_c"]
    assert zone["status"] == "partial"
    assert zone["activity_index"] is None
    assert not zone["experimental_isolation"]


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
        assert socket.receive_json()["data"]["label"].startswith("DRILL")


def test_supabase_auth_restricts_operator_and_caches_verified_session():
    async def scenario():
        calls = []

        def reply(request):
            calls.append(request)
            return httpx.Response(200, json={"email": "operator@example.test"})

        settings = Settings(
            supabase_url="https://project.supabase.co",
            supabase_anon_key="publishable-key",
            operator_emails=("operator@example.test",),
        )
        async with httpx.AsyncClient(transport=httpx.MockTransport(reply)) as http:
            auth = OperatorAuth(settings, http)
            assert await auth("valid-token") == "operator@example.test"
            assert await auth("valid-token") == "operator@example.test"
            assert len(calls) == 1
            assert calls[0].url.path == "/auth/v1/user"

    asyncio.run(scenario())


def test_outbox_syncs_aggregates_to_supabase_without_identifiers():
    async def scenario():
        store = Store(":memory:")
        store.put("metric", "zone_a:window", {"wifi_count": 3, "ble_count": 2})
        requests = []

        def reply(request):
            requests.append(json.loads(request.content))
            return httpx.Response(201)

        settings = Settings(supabase_url="https://project.supabase.co",
                            supabase_service_key="test-service-key")
        async with httpx.AsyncClient(transport=httpx.MockTransport(reply)) as http:
            app = SimpleNamespace(state=SimpleNamespace(store=store, http=http))
            task = asyncio.create_task(sync_outbox(app, settings))
            await asyncio.sleep(0.05)
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
        assert requests[0]["kind"] == "metric"
        assert requests[0]["data"] == {"wifi_count": 3, "ble_count": 2}
        assert not store.pending()
        store.close()

    asyncio.run(scenario())
