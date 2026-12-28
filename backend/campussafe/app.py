import asyncio
import hashlib
import json
import logging
from collections import defaultdict, deque
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from functools import lru_cache
from pathlib import Path

import httpx
import paho.mqtt.client as mqtt
from fastapi import Depends, FastAPI, Header, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import ValidationError

from .config import Settings
from .models import Baseline, DevicePin, Health, Metric, PhoneSOS, PostSOS
from .shuttle import NimBusFeed, ShuttleFeed
from .storage import DEVICE_PIN_KIND, NODE_ZONES, Store, utc_now

log = logging.getLogger(__name__)
WEB_DIR = Path(__file__).resolve().parent / "web"
CAMPUS_MAP_PATH = WEB_DIR / "assets" / "usm-main-campus.json"
NO_STORE = {"Cache-Control": "no-cache, no-store, must-revalidate"}


def _in_ring(lon: float, lat: float, ring: list) -> bool:
    inside = False
    j = len(ring) - 1
    for i, (ax, ay) in enumerate(ring):
        bx, by = ring[j]
        if (ay > lat) != (by > lat) and lon < (bx - ax) * (lat - ay) / (by - ay) + ax:
            inside = not inside
        j = i
    return inside


@lru_cache(maxsize=1)
def _campus_polygons() -> tuple:
    data = json.loads(CAMPUS_MAP_PATH.read_text(encoding="utf-8"))
    return tuple(data["polygons"])


def campus_contains(latitude: float, longitude: float) -> bool:
    return any(
        rings and _in_ring(longitude, latitude, rings[0])
        and not any(_in_ring(longitude, latitude, hole) for hole in rings[1:])
        for rings in _campus_polygons()
    )


class OperatorAuth:
    def __init__(self, settings: Settings, client: httpx.AsyncClient):
        self.settings = settings
        self.client = client
        self.cache: dict[str, tuple[str, datetime]] = {}

    async def __call__(self, token: str) -> str:
        if not token or not self.settings.operator_emails:
            raise HTTPException(401, "Operator access is not configured")
        now = datetime.now(timezone.utc)
        key = hashlib.sha256(token.encode()).hexdigest()
        cached = self.cache.get(key)
        if cached and cached[1] > now:
            return cached[0]
        if not self.settings.supabase_url or not self.settings.supabase_publishable_key:
            raise HTTPException(503, "Supabase Auth is not configured")
        try:
            response = await self.client.get(
                f"{self.settings.supabase_url}/auth/v1/user",
                headers={
                    "apikey": self.settings.supabase_publishable_key,
                    "Authorization": f"Bearer {token}",
                },
            )
        except httpx.RequestError:
            raise HTTPException(503, "Operator login unavailable") from None
        if response.status_code != 200:
            raise HTTPException(401, "Invalid operator session")
        email = str(response.json().get("email", "")).lower()
        if email not in self.settings.operator_emails:
            raise HTTPException(403, "Not an authorized drill operator")
        # Cache only verified tokens, briefly; existing sessions survive short outages.
        self.cache[key] = (email, now + timedelta(minutes=5))
        return email


async def require_operator(request: Request, authorization: str = Header(default="")) -> str:
    if not authorization.startswith("Bearer "):
        raise HTTPException(401, "Operator bearer token required")
    return await request.app.state.auth(authorization[7:])


def create_app(settings: Settings | None = None, auth_hook=None) -> FastAPI:
    settings = settings or Settings.from_env()

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        app.state.store = Store(settings.db_path)
        app.state.http = httpx.AsyncClient(timeout=5)
        app.state.auth = auth_hook or OperatorAuth(settings, app.state.http)
        app.state.sockets = set()
        app.state.drill_attempts = defaultdict(deque)
        app.state.loop = asyncio.get_running_loop()
        app.state.mqtt = None
        sync_task = asyncio.create_task(sync_outbox(app, settings))
        shuttle_task = None
        if settings.shuttle_nimbus_broker_url and settings.shuttle_nimbus_topic:
            feed = NimBusFeed(
                broker_url=settings.shuttle_nimbus_broker_url,
                topic=settings.shuttle_nimbus_topic,
                username=settings.shuttle_nimbus_username,
                password=settings.shuttle_nimbus_password,
                source=settings.shuttle_feed_source,
                on_change=lambda: announce(app),
            )
            app.state.shuttles = feed
            feed.start()
        else:
            app.state.shuttles = ShuttleFeed(
                url=settings.shuttle_feed_url,
                token=settings.shuttle_feed_token,
                source=settings.shuttle_feed_source,
                poll_seconds=settings.shuttle_poll_seconds,
            )
            if app.state.shuttles.configured:
                async def shuttle_loop():
                    while True:
                        if await app.state.shuttles.poll(app.state.http):
                            announce(app)
                        await asyncio.sleep(app.state.shuttles.poll_seconds)
                shuttle_task = asyncio.create_task(shuttle_loop())
        if settings.enable_mqtt:
            client = mqtt.Client(
                mqtt.CallbackAPIVersion.VERSION2,
                client_id="campussafe-gateway",
                protocol=mqtt.MQTTv311,
            )
            if settings.mqtt_username and settings.mqtt_password:
                client.username_pw_set(settings.mqtt_username, settings.mqtt_password)
            if settings.mqtt_ca_file:
                client.tls_set(ca_certs=settings.mqtt_ca_file)

            def connected(client, userdata, flags, reason_code, properties):
                if reason_code == 0:
                    client.subscribe(
                        [("campussafe/sos/+", 1), ("campussafe/metrics/+", 1),
                         ("campussafe/health/+", 1)]
                    )
                else:
                    log.warning("MQTT connection rejected: %s", reason_code)

            def message(client, userdata, msg):
                try:
                    process_mqtt(app, msg.topic, msg.payload)
                except (ValueError, ValidationError, UnicodeDecodeError, json.JSONDecodeError):
                    # Never log an untrusted payload: it might contain a captured identifier.
                    log.warning("Rejected MQTT message on %s", msg.topic)
                except Exception:
                    log.exception("MQTT ingestion failed on %s", msg.topic)

            client.on_connect = connected
            client.on_message = message
            client.connect_async(settings.mqtt_host, settings.mqtt_port, keepalive=30)
            client.loop_start()
            app.state.mqtt = client
        try:
            yield
        finally:
            sync_task.cancel()
            try:
                await sync_task
            except asyncio.CancelledError:
                pass
            if isinstance(app.state.shuttles, NimBusFeed):
                app.state.shuttles.stop()
            if shuttle_task:
                shuttle_task.cancel()
                try:
                    await shuttle_task
                except asyncio.CancelledError:
                    pass
            if app.state.mqtt:
                app.state.mqtt.disconnect()
                app.state.mqtt.loop_stop()
            await app.state.http.aclose()
            app.state.store.close()

    app = FastAPI(title="CampusSafe drill gateway", lifespan=lifespan)

    @app.middleware("http")
    async def revalidate_assets(request: Request, call_next):
        response = await call_next(request)
        if request.url.path.startswith("/assets/"):
            response.headers["Cache-Control"] = "no-cache"
        return response

    app.mount("/assets", StaticFiles(directory=WEB_DIR / "assets"), name="assets")

    @app.get("/healthz")
    def healthz():
        return {"status": "running", "mode": "drill"}

    @app.get("/api/config")
    def public_config():
        expiry = settings.drill_code_expires
        return {
            "label": "DRILL — not monitored for emergencies",
            "supabase_url": settings.supabase_url,
            "supabase_publishable_key": settings.supabase_publishable_key,
            "operator_login_configured": bool(
                settings.supabase_url
                and settings.supabase_publishable_key
                and settings.operator_emails
            ),
            "cloud_sync_configured": bool(
                settings.supabase_url and settings.supabase_secret_key
            ),
            "drill_code_configured": bool(
                settings.drill_code
                and expiry is not None
                and datetime.now(timezone.utc) < expiry
            ),
            "shuttle_feed_configured": settings.shuttle_configured,
            "server_time": utc_now(),
        }

    @app.get("/", include_in_schema=False)
    def operator_dashboard():
        return FileResponse(WEB_DIR / "index.html", headers=NO_STORE)

    @app.get("/sos", include_in_schema=False)
    def drill_phone():
        return FileResponse(WEB_DIR / "sos.html", headers=NO_STORE)

    @app.get("/sw.js", include_in_schema=False)
    def service_worker():
        return FileResponse(
            WEB_DIR / "sw.js",
            media_type="application/javascript",
            headers={**NO_STORE, "Service-Worker-Allowed": "/"},
        )

    @app.get("/manifest.webmanifest", include_in_schema=False)
    def web_manifest():
        return FileResponse(
            WEB_DIR / "manifest.webmanifest",
            media_type="application/manifest+json",
            headers=NO_STORE,
        )

    @app.get("/favicon.ico", include_in_schema=False)
    def favicon():
        return FileResponse(WEB_DIR / "assets" / "icons" / "favicon-32.png")

    @app.post("/api/sos")
    async def phone_sos(payload: PhoneSOS, request: Request):
        if not settings.accepts_drill_code(payload.drill_code):
            raise HTTPException(403, "Invalid or expired drill code")
        store = request.app.state.store
        existing = store.get("incident", payload.event_id)
        if existing:
            return {"id": existing["id"], "state": existing["state"], "drill": True}
        attempts = request.app.state.drill_attempts[payload.test_id]
        now = datetime.now(timezone.utc)
        while attempts and now - attempts[0] > timedelta(minutes=1):
            attempts.popleft()
        if len(attempts) >= 10:
            raise HTTPException(429, "Drill rate limit reached")
        attempts.append(now)
        incident = {
            "id": payload.event_id,
            "source": "phone",
            "state": "received",
            "test_id": payload.test_id,
            "zone_id": payload.zone_id,
            "latitude": payload.latitude,
            "longitude": payload.longitude,
            "accuracy_m": payload.accuracy_m,
            "location_source": "gps" if payload.latitude is not None else
            "manual_zone" if payload.zone_id else "unknown",
            "created_at": utc_now(),
            "updated_at": utc_now(),
        }
        if store.put("incident", payload.event_id, incident, event_id=payload.event_id):
            announce(request.app)
        return {"id": incident["id"], "state": "received", "drill": True}

    @app.get("/api/dashboard")
    def dashboard(request: Request, operator: str = Depends(require_operator)):
        return dashboard_snapshot(request.app)

    @app.post("/api/baselines/{zone_id}")
    async def set_baseline(
        zone_id: str, baseline: Baseline, request: Request,
        operator: str = Depends(require_operator),
    ):
        if zone_id not in NODE_ZONES.values():
            raise HTTPException(404, "Unknown zone")
        row = {"zone_id": zone_id, **baseline.model_dump(), "updated_at": utc_now(),
               "updated_by": operator}
        request.app.state.store.put("baseline", zone_id, row)
        announce(request.app)
        return row

    @app.put("/api/pins/{node_id}")
    async def save_device_pin(
        node_id: str, pin: DevicePin, request: Request,
        operator: str = Depends(require_operator),
    ):
        if node_id not in NODE_ZONES:
            raise HTTPException(404, "Unknown device")
        try:
            inside = campus_contains(pin.latitude, pin.longitude)
        except (OSError, ValueError, KeyError, TypeError):
            raise HTTPException(503, "Campus boundary is unavailable") from None
        if not inside:
            raise HTTPException(
                422, "Device location must be inside the mapped USM Main Campus boundary"
            )
        row = {
            "node_id": node_id, "zone_id": NODE_ZONES[node_id],
            "latitude": pin.latitude, "longitude": pin.longitude,
            "updated_at": utc_now(), "updated_by": operator,
        }
        request.app.state.store.put(DEVICE_PIN_KIND, node_id, row)
        announce(request.app)
        return {
            key: row[key]
            for key in ("node_id", "zone_id", "latitude", "longitude", "updated_at")
        }

    @app.delete("/api/pins/{node_id}")
    async def remove_device_pin(
        node_id: str, request: Request, operator: str = Depends(require_operator),
    ):
        if node_id not in NODE_ZONES:
            raise HTTPException(404, "Unknown device")
        removed = request.app.state.store.delete(DEVICE_PIN_KIND, node_id)
        if removed:
            announce(request.app)
        return {"node_id": node_id, "removed": removed}

    @app.post("/api/incidents/{incident_id}/{action}")
    async def transition(
        incident_id: str, action: str, request: Request,
        operator: str = Depends(require_operator),
    ):
        next_state = {"acknowledge": ("received", "acknowledged"),
                      "dispatch": ("acknowledged", "dispatched"),
                      "resolve": ("dispatched", "resolved")}
        if action not in next_state:
            raise HTTPException(404, "Unknown action")
        store = request.app.state.store
        before, after = next_state[action]
        try:
            incident = store.transition(incident_id, before, after, action, operator)
        except ValueError as exc:
            raise HTTPException(409, str(exc)) from None
        if not incident:
            raise HTTPException(404, "Unknown incident")
        if action == "acknowledge" and incident["source"] == "call_post":
            publish_command(request.app, incident_id, "acknowledged")
        announce(request.app)
        return {"id": incident_id, "state": after, "drill": True}

    @app.websocket("/ws/dashboard")
    async def dashboard_socket(socket: WebSocket):
        await socket.accept()
        try:
            first = await asyncio.wait_for(socket.receive_json(), timeout=5)
            if first.get("type") != "auth" or not isinstance(first.get("access_token"), str):
                await socket.close(code=1008)
                return
            try:
                await socket.app.state.auth(first["access_token"])
            except HTTPException:
                await socket.close(code=1008)
                return
            socket.app.state.sockets.add(socket)
            await socket.send_json({"type": "dashboard", "data": dashboard_snapshot(socket.app)})
            deadline = asyncio.get_running_loop().time() + 300
            while True:
                # Reconnect and reauthorize periodically; do not leave old sessions open forever.
                await asyncio.wait_for(
                    socket.receive_text(), timeout=max(0, deadline - asyncio.get_running_loop().time())
                )
        except asyncio.TimeoutError:
            await socket.close(code=1008)
        except WebSocketDisconnect:
            pass
        finally:
            socket.app.state.sockets.discard(socket)

    return app


def dashboard_snapshot(app: FastAPI) -> dict:
    snapshot = app.state.store.snapshot()
    snapshot["shuttles"] = app.state.shuttles.snapshot()
    return snapshot


def announce(app: FastAPI):
    async def send():
        event = {"type": "dashboard", "data": dashboard_snapshot(app)}
        for socket in tuple(app.state.sockets):
            try:
                await socket.send_json(event)
            except (RuntimeError, WebSocketDisconnect):
                app.state.sockets.discard(socket)

    app.state.loop.call_soon_threadsafe(lambda: asyncio.create_task(send()))


def publish_command(app: FastAPI, incident_id: str, state: str):
    if app.state.mqtt:
        app.state.mqtt.publish(
            "campussafe/command/post_01",
            json.dumps({"schema_version": 1, "incident_id": incident_id,
                        "state": state, "timestamp": utc_now()}),
            qos=1,
            retain=False,
        )


def process_mqtt(app: FastAPI, topic: str, payload: bytes) -> bool:
    if len(payload) > 4096:
        raise ValueError("Oversized message")
    data = json.loads(payload.decode("utf-8"))
    prefix, _, node = topic.rpartition("/")
    store = app.state.store
    if prefix == "campussafe/sos" and node == "post_01":
        event = PostSOS.model_validate(data)
        if event.node_id != node:
            raise ValueError("Post node does not match topic")
        incident = {
            "id": event.event_id, "source": "call_post", "state": "received",
            "test_id": None, "zone_id": "zone_c", "latitude": None,
            "longitude": None, "accuracy_m": None, "location_source": "fixed_post",
            "pir_motion": event.pir_motion, "created_at": utc_now(), "updated_at": utc_now(),
        }
        inserted = store.put("incident", event.event_id, incident, event_id=event.event_id)
        # Duplicate QoS 1 delivery still gets an acknowledgment to the post.
        publish_command(app, event.event_id, "received")
    elif prefix == "campussafe/metrics" and node in NODE_ZONES.values():
        event = Metric.model_validate(data)
        if event.zone_id != node or NODE_ZONES.get(event.node_id) != node:
            raise ValueError("Metric origin does not match topic")
        key = f"{node}:{event.window_start.isoformat()}"
        inserted = store.put("metric", key, event.model_dump(mode="json"),
                             event_id=event.event_id)
    elif prefix == "campussafe/health" and node in NODE_ZONES:
        event = Health.model_validate(data)
        if event.node_id != node:
            raise ValueError("Health origin does not match topic")
        heartbeat = {**event.model_dump(mode="json"), "last_seen": utc_now()}
        inserted = store.put("health", node, heartbeat,
                             event_id=event.event_id)
    else:
        raise ValueError("Unknown topic")
    if inserted:
        announce(app)
    return inserted


async def sync_outbox(app: FastAPI, settings: Settings):
    while True:
        if settings.supabase_url and settings.supabase_secret_key:
            for kind, key, raw, updated in app.state.store.pending():
                try:
                    response = await app.state.http.post(
                        f"{settings.supabase_url}/rest/v1/gateway_records?on_conflict=kind,key",
                        headers={
                            "apikey": settings.supabase_secret_key,
                            "Authorization": f"Bearer {settings.supabase_secret_key}",
                            "Prefer": "resolution=merge-duplicates,return=minimal",
                        },
                        json={"kind": kind, "key": key, "data": json.loads(raw),
                              "updated_at": updated},
                    )
                    response.raise_for_status()
                except (httpx.HTTPError, ValueError) as exc:
                    log.warning("Cloud sync delayed: %s", type(exc).__name__)
                    break
                app.state.store.synced(kind, key, raw, updated)
        await asyncio.sleep(3)


app = create_app()
