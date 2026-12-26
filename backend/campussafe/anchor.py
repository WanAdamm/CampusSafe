"""CampusSafe drill anchor: counts nearby BLE advertisements and publishes aggregates.

Only salted digests of radio addresses seen during the current 60-second window
are held in memory; raw addresses are never logged, persisted, or published.
BLE can scan over raw HCI or observe an already active BlueZ discovery
without starting another scan.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import logging
import os
import re
import secrets
import shutil
import signal
import subprocess
import threading
import time
import uuid
from datetime import datetime, timedelta, timezone

import paho.mqtt.client as mqtt

from campussafe.models import Health, Metric

log = logging.getLogger("campussafe.anchor")

ANSI = re.compile(r"\x1b\[[0-9;]*[A-Za-z]")
LESCAN_MAC = re.compile(r"^\s*((?:[0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2})\b")
BLUEZ_PATH = re.compile(r"^/org/bluez/([a-z0-9]+)/dev_((?:[0-9A-Fa-f]{2}_){5}[0-9A-Fa-f]{2})$")
HCITOOL = shutil.which("hcitool") or "hcitool"
STDBUF = shutil.which("stdbuf")
SALT_ROTATE_SECONDS = 900  # 15 minutes


def new_salt() -> bytes:
    return secrets.token_bytes(32)


def observation_key(salt: bytes, address: bytes) -> bytes:
    """Salted digest used only for in-memory deduplication within a window."""
    return hmac.new(salt, address, hashlib.sha256).digest()


def iso_utc(moment: datetime) -> str:
    return moment.astimezone(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def parse_lescan_mac(line: str) -> str | None:
    """Return the device address from an hcitool lescan output line, if any."""
    match = LESCAN_MAC.match(ANSI.sub("", line))
    return match.group(1).upper() if match else None


def bluez_device_address(path: str, adapter: str) -> bytes | None:
    """Extract an address only for devices on this BlueZ adapter."""
    match = BLUEZ_PATH.fullmatch(str(path))
    return (bytes.fromhex(match.group(2).replace("_", ""))
            if match and match.group(1) == adapter else None)


def build_metric(node_id: str, zone_id: str, window_start: datetime,
                 ble_healthy: bool, ble_count: int | None) -> dict:
    payload = {
        "schema_version": 1,
        "event_id": str(uuid.uuid4()),
        "node_id": node_id,
        "timestamp": iso_utc(datetime.now(timezone.utc)),
        "zone_id": zone_id,
        "window_start": iso_utc(window_start),
        "wifi_count": None,
        "ble_count": ble_count if ble_healthy else None,
        "wifi_healthy": False,
        "ble_healthy": ble_healthy,
    }
    Metric.model_validate(payload)
    return payload


def build_health(node_id: str) -> dict:
    payload = {
        "schema_version": 1,
        "event_id": str(uuid.uuid4()),
        "node_id": node_id,
        "timestamp": iso_utc(datetime.now(timezone.utc)),
        "online": True,
    }
    Health.model_validate(payload)
    return payload


class BleScanner:
    """Passive BLE scan over raw HCI; only salted digests stay in memory."""

    def __init__(self, hci: str = "hci0"):
        self.hci = hci
        self._lock = threading.Lock()
        self._salt = new_salt()
        self._seen: set[bytes] = set()
        self._failed = False
        self._stopping = threading.Event()
        self._proc: subprocess.Popen | None = None
        self._thread = threading.Thread(target=self._run, name="ble-scan", daemon=True)

    def start(self):
        self._thread.start()

    def stop(self):
        self._stopping.set()
        proc = self._proc
        if proc is not None and proc.poll() is None:
            # hcitool disables the controller's LE scan on SIGINT, not SIGTERM.
            proc.send_signal(signal.SIGINT)
        self._thread.join(timeout=3)
        if proc is not None and proc.poll() is None:
            proc.terminate()
            self._thread.join(timeout=2)
        if proc is not None and proc.poll() is None:
            proc.kill()
            self._thread.join(timeout=2)

    def rotate_salt(self):
        with self._lock:
            self._salt = new_salt()

    def observe(self, address: bytes):
        with self._lock:
            self._seen.add(observation_key(self._salt, address))

    def summary(self) -> tuple[bool, int | None]:
        with self._lock:
            proc = self._proc
            healthy = proc is not None and proc.poll() is None and not self._failed
            count = len(self._seen) if healthy else None
            self._seen.clear()
            self._failed = False
        return healthy, count

    def _run(self):
        base = [HCITOOL, "-i", self.hci, "lescan", "--passive", "--duplicates"]
        command = [STDBUF, "-oL", "-eL", *base] if STDBUF else base
        while not self._stopping.is_set():
            try:
                proc = subprocess.Popen(
                    command,
                    stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                    text=True, bufsize=1,
                )
            except OSError:
                with self._lock:
                    self._failed = True
                log.warning("BLE scanner could not start hcitool; retrying")
                self._stopping.wait(5)
                continue
            self._proc = proc
            with self._lock:
                self._failed = False
            try:
                assert proc.stdout is not None
                for line in proc.stdout:
                    mac = parse_lescan_mac(line)
                    if mac:
                        self.observe(bytes.fromhex(mac.replace(":", "")))
            finally:
                code = proc.wait()
                if proc.stdout is not None:
                    proc.stdout.close()
            if self._stopping.is_set():
                break
            with self._lock:
                self._failed = True
            log.warning("BLE scan stopped unexpectedly (exit %s); retrying", code)
            self._stopping.wait(2)


class BluezObserver(BleScanner):
    """Read advertisement updates from a *different* active BlueZ scanner.

    Does not start discovery or change the radio; counts are unavailable if
    that scanner stops. This avoids disrupting other applications on the Pi 4.
    """

    def __init__(self, hci: str = "hci0"):
        super().__init__(hci)
        self._discovering = False
        self._ready = False
        self._loop = None

    def stop(self):
        self._stopping.set()
        if self._loop is not None:
            from gi.repository import GLib
            GLib.idle_add(self._loop.quit)
        self._thread.join(timeout=5)

    def summary(self) -> tuple[bool, int | None]:
        with self._lock:
            healthy = self._ready and self._discovering and not self._failed
            count = len(self._seen) if healthy else None
            self._seen.clear()
            self._failed = False
        return healthy, count

    def _on_properties_changed(self, interface, changed, invalidated, path=None):
        if self._stopping.is_set():
            return
        if interface == "org.bluez.Adapter1" and path == f"/org/bluez/{self.hci}":
            if "Discovering" in changed:
                with self._lock:
                    self._discovering = bool(changed["Discovering"])
                    if not self._discovering:
                        self._failed = True
        elif interface == "org.bluez.Device1" and "RSSI" in changed:
            address = bluez_device_address(path, self.hci)
            if address:
                with self._lock:
                    if self._discovering:
                        self._seen.add(observation_key(self._salt, address))

    def _run(self):
        try:
            import dbus
            import dbus.mainloop.glib
            from gi.repository import GLib

            dbus.mainloop.glib.DBusGMainLoop(set_as_default=True)
            bus = dbus.SystemBus()
            props = dbus.Interface(
                bus.get_object("org.bluez", f"/org/bluez/{self.hci}"),
                "org.freedesktop.DBus.Properties",
            )

            def check_discovery():
                if self._stopping.is_set():
                    return False
                try:
                    discovering = bool(props.Get("org.bluez.Adapter1", "Discovering"))
                except Exception:
                    discovering = False
                with self._lock:
                    if not discovering:
                        self._failed = True
                    self._discovering = discovering
                return True

            bus.add_signal_receiver(
                self._on_properties_changed,
                dbus_interface="org.freedesktop.DBus.Properties",
                signal_name="PropertiesChanged",
                bus_name="org.bluez",
                path_keyword="path",
            )
            self._loop = GLib.MainLoop()
            check_discovery()
            GLib.timeout_add_seconds(5, check_discovery)
            with self._lock:
                self._ready = True
            log.info("BlueZ observer attached to %s; does not start discovery", self.hci)
            if not self._stopping.is_set():
                self._loop.run()
        except Exception as exc:
            log.warning("BlueZ observer unavailable (%s)", type(exc).__name__)
        finally:
            with self._lock:
                self._ready = False
                self._discovering = False


class Publisher:
    def __init__(self, host: str, port: int, username: str, password: str,
                 ca_file: str, client_id: str):
        self.client = mqtt.Client(
            mqtt.CallbackAPIVersion.VERSION2,
            client_id=client_id,
            protocol=mqtt.MQTTv311,
        )
        if username and password:
            self.client.username_pw_set(username, password)
        if ca_file:
            self.client.tls_set(ca_certs=ca_file)
        self.client.reconnect_delay_set(1, 30)

        def connected(client, userdata, flags, reason_code, properties):
            if reason_code == 0:
                log.info("MQTT connected")
            else:
                log.warning("MQTT connection rejected: %s", reason_code)

        self.client.on_connect = connected
        self.host = host
        self.port = port

    def connect(self) -> bool:
        while True:
            try:
                self.client.connect(self.host, self.port, keepalive=30)
                break
            except OSError as exc:
                log.warning("MQTT broker %s:%s not reachable (%s); retrying",
                            self.host, self.port, type(exc).__name__)
                time.sleep(5)
        self.client.loop_start()
        return True

    def publish(self, topic: str, payload: dict):
        info = self.client.publish(
            topic, json.dumps(payload, separators=(",", ":")), qos=1, retain=False
        )
        if info.rc != mqtt.MQTT_ERR_SUCCESS:
            log.warning("MQTT publish to %s failed (%s)", topic, info.rc)

    def close(self):
        try:
            self.client.disconnect()
        finally:
            self.client.loop_stop()


def main() -> int:
    logging.basicConfig(
        level=os.getenv("ANCHOR_LOG_LEVEL", "INFO"),
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )
    node_id = os.getenv("ANCHOR_NODE_ID", "anchor_1")
    zone_id = os.getenv("ANCHOR_ZONE_ID", "zone_a")
    if zone_id not in ("zone_a", "zone_b", "zone_c"):
        log.error("ANCHOR_ZONE_ID must be zone_a, zone_b, or zone_c")
        return 2
    host = os.getenv("ANCHOR_MQTT_HOST", "127.0.0.1")
    port = int(os.getenv("ANCHOR_MQTT_PORT", "1883"))
    username = os.getenv("ANCHOR_MQTT_USERNAME", "")
    password = os.getenv("ANCHOR_MQTT_PASSWORD", "")
    ca_file = os.getenv("ANCHOR_MQTT_CA_FILE", "")
    ble_hci = os.getenv("ANCHOR_BLE_HCI", "hci0")
    ble_source = os.getenv("ANCHOR_BLE_SOURCE", "hci")
    ble_enabled = os.getenv("ANCHOR_BLE_ENABLED", "1") != "0"
    health_seconds = max(5, int(os.getenv("ANCHOR_HEALTH_SECONDS", "30")))
    if ble_source not in ("hci", "bluez-observer"):
        log.error("ANCHOR_BLE_SOURCE must be hci or bluez-observer")
        return 2
    if host not in ("127.0.0.1", "::1", "localhost") and not ca_file:
        log.error("Remote MQTT requires ANCHOR_MQTT_CA_FILE for TLS verification")
        return 2

    stop = threading.Event()

    def request_stop(signum, frame):
        stop.set()

    signal.signal(signal.SIGTERM, request_stop)
    signal.signal(signal.SIGINT, request_stop)

    log.info("Anchor %s for %s starting (BLE %s)",
             node_id, zone_id, ble_hci if ble_enabled else "off")
    ble = BluezObserver(ble_hci) if ble_source == "bluez-observer" else BleScanner(ble_hci)
    if ble_enabled:
        ble.start()
    publisher = Publisher(host, port, username, password, ca_file, f"campussafe-{node_id}")
    publisher.connect()

    try:
        next_health = 0.0
        started_at = datetime.now(timezone.utc)
        window_end = started_at.replace(second=0, microsecond=0) + timedelta(minutes=1)
        while not stop.is_set():
            monotonic = time.monotonic()
            if monotonic >= next_health:
                publisher.publish(f"campussafe/health/{node_id}", build_health(node_id))
                next_health = monotonic + health_seconds

            now = datetime.now(timezone.utc)
            if now >= window_end:
                ble_ok, ble_count = ble.summary()
                window_start = window_end - timedelta(minutes=1)
                if now - window_end > timedelta(seconds=5):
                    log.warning("Skipped a late 60-second window; counts reset")
                elif started_at > window_start:
                    log.info("Skipping initial partial window before %s", iso_utc(window_end))
                else:
                    payload = build_metric(
                        node_id, zone_id, window_start,
                        ble_ok, ble_count,
                    )
                    publisher.publish(f"campussafe/metrics/{zone_id}", payload)
                    log.info(
                        "Window %s: BLE %s (%s)",
                        payload["window_start"],
                        payload["ble_count"] if ble_ok else "unavailable",
                        "healthy" if ble_ok else "unhealthy",
                    )
                window_end = datetime.now(timezone.utc).replace(
                    second=0, microsecond=0
                ) + timedelta(minutes=1)
                next_window_start = window_end - timedelta(minutes=1)
                if int(next_window_start.timestamp()) % SALT_ROTATE_SECONDS == 0:
                    ble.rotate_salt()
                continue

            sleep_for = min(
                max(0.05, (window_end - now).total_seconds()),
                0.5,
            )
            stop.wait(sleep_for)
    finally:
        if ble_enabled:
            ble.stop()
        publisher.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
