"""Optional shuttle/bus feed adapters.

Two approved-feed modes are supported:

* NimBus locator MQTT feed (``CAMPUSSAFE_SHUTTLE_NIMBUS_*``), used for USM
  routes A-E.
* An explicit JSON feed URL (``CAMPUSSAFE_SHUTTLE_FEED_URL``).

No third-party endpoints or credentials are embedded here.  Shuttle state is
separate from CampusSafe SOS and incident data; the dashboard labels bus
positions as operator-feed data and does not present them as emergency
information.
"""

from __future__ import annotations

import json
import logging
import math
import secrets
import threading
from datetime import datetime, timedelta, timezone
from typing import Any, Callable
from urllib.parse import urlparse

import paho.mqtt.client as mqtt

log = logging.getLogger(__name__)

LIVE_AFTER_SECONDS = 60
HIDE_AFTER_SECONDS = 300

# NimBus locator ids are mapped to the route letters used on the dashboard.
ROUTE_ALIASES = {
    "A": "A", "119730": "A",
    "B": "B", "119731": "B",
    "C": "C", "119732": "C",
    "D": "D", "119733": "D",
    "E": "E", "119734": "E",
    "T310": "T310",
}


def _finite_number(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    number = float(value)
    return number if math.isfinite(number) else None


def _parse_timestamp(value: Any) -> datetime | None:
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, datetime):
        parsed = value
    elif isinstance(value, (int, float)):
        number = _finite_number(value)
        if number is None or number <= 0:
            return None
        if number > 1e12:
            number /= 1000.0
        try:
            parsed = datetime.fromtimestamp(number, tz=timezone.utc)
        except (OverflowError, OSError, ValueError):
            return None
    elif isinstance(value, str) and value.strip():
        text = value.strip()
        if text.endswith(("Z", "z")):
            text = f"{text[:-1]}+00:00"
        try:
            parsed = datetime.fromisoformat(text)
        except ValueError:
            try:
                numeric = float(text)
            except ValueError:
                return None
            return _parse_timestamp(numeric)
    else:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def _parse_route_id(value: Any) -> str | None:
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        number = _finite_number(value)
        if number is None:
            return None
        key = str(int(number)) if number.is_integer() else str(number)
    elif isinstance(value, str):
        key = value.strip().upper()
    else:
        return None
    return ROUTE_ALIASES.get(key)


def normalize_shuttle_feed(payload: Any, *, received_at: datetime | None = None) -> tuple[str, list[dict]]:
    """Normalize an approved feed payload to dashboard-safe bus records.

    Accepted payload shape (Rapid Penang ``fixes`` style is also accepted)::

        {
          "source": "optional label ignored for display",
          "fetchedAt": 1798431425254,
          "buses": [
            {"id": "bus-1", "routeId": "A", "lat": 5.357, "lng": 100.30,
             "heading": 90, "fixAt": 1798431400000}
          ]
        }

    Invalid coordinates, unknown routes, and malformed entries are dropped.
    """
    if not isinstance(payload, dict):
        raise ValueError("Shuttle feed must be a JSON object")
    raw_buses = payload.get("buses")
    if raw_buses is None:
        raw_buses = payload.get("fixes")
    if not isinstance(raw_buses, list):
        raise ValueError("Shuttle feed must include a buses list")

    received = received_at or datetime.now(timezone.utc)
    if received.tzinfo is None:
        received = received.replace(tzinfo=timezone.utc)
    received = received.astimezone(timezone.utc)
    feed_time = _parse_timestamp(payload.get("fetchedAt", payload.get("fetched_at")))
    default_fix = feed_time or received
    buses_by_key: dict[tuple[str, str], dict] = {}

    for index, raw in enumerate(raw_buses):
        if not isinstance(raw, dict):
            continue
        route_id = _parse_route_id(raw.get("route_id", raw.get("routeId", raw.get("route"))))
        if route_id is None:
            continue
        latitude = _finite_number(raw.get("lat", raw.get("latitude")))
        longitude = _finite_number(raw.get("lng", raw.get("lon", raw.get("longitude"))))
        if latitude is None or longitude is None:
            continue
        if not (-90 <= latitude <= 90) or not (-180 <= longitude <= 180):
            continue
        raw_id = raw.get("id", raw.get("busId", raw.get("vehicle_id", raw.get("vehicleId"))))
        if raw_id is not None and not isinstance(raw_id, bool):
            bus_id = str(raw_id).strip()[:64]
        else:
            bus_id = ""
        if not bus_id:
            bus_id = f"{route_id}-{index}"
        fix_time = _parse_timestamp(raw.get("fix_at", raw.get("fixAt", raw.get("timestamp")))) or default_fix
        heading = _finite_number(raw.get("heading", raw.get("bearing")))
        record = {
            "id": bus_id,
            "route_id": route_id,
            "latitude": round(latitude, 6),
            "longitude": round(longitude, 6),
            "heading": round(heading % 360, 1) if heading is not None else None,
            "fix_at": fix_time.isoformat(),
        }
        key = (route_id, bus_id)
        existing = buses_by_key.get(key)
        if existing is None or record["fix_at"] > existing["fix_at"]:
            buses_by_key[key] = record

    buses = sorted(buses_by_key.values(), key=lambda bus: (bus["route_id"], bus["id"]))
    return default_fix.isoformat(), buses


class ShuttleFeed:
    """In-memory poller state for one optional approved shuttle feed."""

    def __init__(
        self,
        url: str = "",
        token: str = "",
        source: str = "Approved shuttle feed",
        poll_seconds: int = 20,
    ):
        self.url = (url or "").strip()
        self.token = (token or "").strip()
        self.source = (source or "").strip() or "Approved shuttle feed"
        self.poll_seconds = max(10, min(300, int(poll_seconds)))
        self._status = "unconfigured" if not self.url else "unavailable"
        self._fetched_at: str | None = None
        self._buses: list[dict] = []

    @property
    def configured(self) -> bool:
        return bool(self.url)

    def snapshot(self) -> dict:
        return {
            "status": self._status,
            "source": self.source,
            "fetched_at": self._fetched_at,
            "poll_seconds": self.poll_seconds,
            "live_after_seconds": LIVE_AFTER_SECONDS,
            "hide_after_seconds": HIDE_AFTER_SECONDS,
            "buses": [dict(bus) for bus in self._buses],
        }

    async def poll(self, client, now: datetime | None = None) -> bool:
        """Poll once; return True when the public snapshot changed."""
        if not self.url:
            return False
        before = self.snapshot()
        headers = {
            "Accept": "application/json",
            "User-Agent": "CampusSafe-shuttle-feed/1",
        }
        if self.token:
            headers["Authorization"] = f"Bearer {self.token}"
        try:
            response = await client.get(self.url, headers=headers)
            response.raise_for_status()
            fetched_at, buses = normalize_shuttle_feed(response.json(), received_at=now)
        except Exception as exc:  # Keep the gateway alive on any feed failure.
            # Never log the URL, token, or payload; only the error class.
            log.warning("Shuttle feed poll failed: %s", type(exc).__name__)
            self._status = "unavailable"
        else:
            self._status = "ok"
            self._fetched_at = fetched_at
            self._buses = buses
        return self.snapshot() != before


def normalize_nimbus_message(topic: str, payload: Any) -> dict | None:
    """Normalize one NimBus locator MQTT message to a dashboard bus record.

    NimBus topics look like ``nimbus/locator/<locator-id>/<bus-id>`` and
    payloads look like::

        {
          "id": 600931231,
          "msg": {
            "pos": {"x": 100.3009, "y": 5.3570, "c": 22, "s": 27},
            "t": 1798432340,
            "r": 119730
          }
        }

    Invalid, unknown-route, placeholder-id, and incomplete messages return
    ``None`` so callers can ignore them without logging sensitive payloads.
    """
    if isinstance(payload, (bytes, bytearray)):
        try:
            payload = json.loads(payload.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            return None
    elif isinstance(payload, str):
        try:
            payload = json.loads(payload)
        except json.JSONDecodeError:
            return None
    if not isinstance(payload, dict):
        return None
    message = payload.get("msg")
    if not isinstance(message, dict):
        message = payload
    position = message.get("pos")
    if not isinstance(position, dict):
        return None

    raw_id = payload.get("id")
    if raw_id is None and isinstance(topic, str):
        raw_id = topic.rsplit("/", 1)[-1]
    if raw_id is None or isinstance(raw_id, bool):
        return None
    if isinstance(raw_id, (int, float)):
        bus_number = _finite_number(raw_id)
    elif isinstance(raw_id, str) and raw_id.strip():
        try:
            bus_number = _finite_number(float(raw_id.strip()))
        except ValueError:
            return None
    else:
        return None
    if bus_number is None or bus_number <= 0 or not bus_number.is_integer():
        return None
    bus_id = str(int(bus_number))
    # NimBus uses 4-prefixed placeholder ids for non-vehicle entries.
    if bus_id.startswith("4"):
        return None

    route_id = _parse_route_id(message.get("r"))
    if route_id is None:
        return None
    latitude = _finite_number(position.get("y"))
    longitude = _finite_number(position.get("x"))
    if latitude is None or longitude is None:
        return None
    if not (-90 <= latitude <= 90) or not (-180 <= longitude <= 180):
        return None
    fix_time = _parse_timestamp(message.get("t"))
    if fix_time is None:
        return None
    heading = _finite_number(position.get("c"))
    return {
        "id": bus_id,
        "route_id": route_id,
        "latitude": round(latitude, 6),
        "longitude": round(longitude, 6),
        "heading": round(heading % 360, 1) if heading is not None else None,
        "fix_at": fix_time.isoformat(),
    }


class NimBusFeed:
    """Push feed for the NimBus locator MQTT stream (configured, no hard-coded
    broker, topic, or credentials).

    The connection runs in paho's background thread.  Feed state is guarded by a
    lock because snapshots are read from the ASGI thread while messages arrive
    on the MQTT thread.
    """

    MAX_BUSES = 200

    def __init__(
        self,
        broker_url: str = "",
        topic: str = "",
        username: str = "",
        password: str = "",
        source: str = "NimBus locator",
        on_change: Callable[[], None] | None = None,
    ):
        self.broker_url = (broker_url or "").strip()
        self.topic = (topic or "").strip()
        self.username = (username or "").strip()
        self.password = password or ""
        self.source = (source or "").strip() or "NimBus locator"
        self._on_change = on_change
        self._lock = threading.Lock()
        self._status = "unconfigured" if not self.configured else "unavailable"
        self._buses: dict[str, dict] = {}
        self._client: mqtt.Client | None = None
        self._stopping = False

    @property
    def configured(self) -> bool:
        return bool(self.broker_url and self.topic)

    def snapshot(self) -> dict:
        with self._lock:
            buses = sorted(
                (dict(bus) for bus in self._buses.values()),
                key=lambda bus: (bus["route_id"], bus["id"]),
            )
            fetched_at = max((bus["fix_at"] for bus in buses), default=None)
            return {
                "status": self._status,
                "source": self.source,
                "fetched_at": fetched_at,
                "poll_seconds": 0,
                "live_after_seconds": LIVE_AFTER_SECONDS,
                "hide_after_seconds": HIDE_AFTER_SECONDS,
                "buses": buses,
            }

    def _set_status(self, status: str) -> bool:
        with self._lock:
            if self._status == status:
                return False
            self._status = status
            return True

    def mark_connected(self) -> bool:
        return self._set_status("ok")

    def mark_disconnected(self) -> bool:
        return self._set_status("unavailable")

    def ingest(self, topic: str, payload: Any, *, now: datetime | None = None) -> bool:
        """Ingest one message; return True when the public snapshot changed."""
        bus = normalize_nimbus_message(topic, payload)
        if bus is None:
            return False
        current = now or datetime.now(timezone.utc)
        if current.tzinfo is None:
            current = current.replace(tzinfo=timezone.utc)
        current = current.astimezone(timezone.utc)
        fix_time = _parse_timestamp(bus["fix_at"])
        if fix_time is None:
            return False
        if fix_time > current + timedelta(seconds=30):
            return False
        if (current - fix_time).total_seconds() > HIDE_AFTER_SECONDS:
            # Old retained messages should not appear as live or ageing buses.
            return False
        with self._lock:
            previous = self._buses.get(bus["id"])
            if previous is not None and previous["fix_at"] >= bus["fix_at"]:
                return False
            if previous is None and len(self._buses) >= self.MAX_BUSES:
                oldest = min(self._buses, key=lambda key: self._buses[key]["fix_at"])
                del self._buses[oldest]
            self._buses[bus["id"]] = bus
        return True

    def _notify(self) -> None:
        if self._stopping or self._on_change is None:
            return
        try:
            self._on_change()
        except Exception as exc:  # Never let dashboard broadcast failures kill MQTT.
            log.warning("NimBus shuttle update notification failed: %s", type(exc).__name__)

    def start(self) -> bool:
        """Start the background MQTT subscriber; safe to call once."""
        if not self.configured or self._client is not None:
            return False
        parsed = urlparse(self.broker_url)
        scheme = parsed.scheme.lower()
        if scheme not in ("wss", "ws", "mqtts", "mqtt") or not parsed.hostname:
            log.warning("NimBus shuttle feed has invalid broker configuration")
            self.mark_disconnected()
            return False
        try:
            port = parsed.port or {
                "wss": 443,
                "ws": 80,
                "mqtts": 8883,
                "mqtt": 1883,
            }[scheme]
        except ValueError:
            log.warning("NimBus shuttle feed has invalid broker port configuration")
            self.mark_disconnected()
            return False
        transport = "websockets" if scheme in ("ws", "wss") else "tcp"
        client = mqtt.Client(
            mqtt.CallbackAPIVersion.VERSION2,
            client_id=f"campussafe-shuttle-{secrets.token_hex(4)}",
            protocol=mqtt.MQTTv5,
            transport=transport,
        )
        if self.username:
            client.username_pw_set(self.username, self.password or None)
        if scheme in ("wss", "mqtts"):
            client.tls_set()
        if transport == "websockets":
            ws_path = parsed.path if parsed.path and parsed.path != "/" else "/mqtt"
            client.ws_set_options(path=ws_path)
        client.reconnect_delay_set(min_delay=1, max_delay=30)

        def connected(client, userdata, flags, reason_code, properties):
            if reason_code == 0:
                client.subscribe(self.topic, qos=0)
                changed = self.mark_connected()
            else:
                log.warning("NimBus shuttle MQTT connection rejected: %s", reason_code)
                changed = self.mark_disconnected()
            if changed:
                self._notify()

        def connect_failed(client, userdata):
            if self.mark_disconnected():
                self._notify()

        def disconnected(client, userdata, disconnect_flags, reason_code, properties):
            if self._stopping:
                return
            if self.mark_disconnected():
                self._notify()

        def message(client, userdata, msg):
            try:
                changed = self.ingest(msg.topic, msg.payload)
            except Exception as exc:
                log.warning("Rejected NimBus shuttle message: %s", type(exc).__name__)
                return
            if changed:
                self._notify()

        client.on_connect = connected
        client.on_connect_fail = connect_failed
        client.on_disconnect = disconnected
        client.on_message = message
        self._stopping = False
        self._client = client
        try:
            client.connect_async(parsed.hostname, port, keepalive=30)
            client.loop_start()
        except Exception as exc:
            log.warning("NimBus shuttle feed failed to start: %s", type(exc).__name__)
            self._client = None
            self.mark_disconnected()
            return False
        return True

    def stop(self) -> None:
        self._stopping = True
        client = self._client
        self._client = None
        if client is None:
            return
        try:
            client.disconnect()
            client.loop_stop()
        except Exception as exc:
            log.warning("NimBus shuttle feed failed to stop cleanly: %s", type(exc).__name__)
