import json
import signal
import uuid
from datetime import datetime, timezone
from pathlib import Path

from campussafe import anchor
from campussafe.models import Health, Metric


def test_lescan_parser_reads_only_device_lines():
    assert anchor.parse_lescan_mac("76:4C:00:5B:C2:EE (unknown)") == "76:4C:00:5B:C2:EE"
    assert anchor.parse_lescan_mac("CB:F7:80:18:BF:51 Amazfit Helio Strap") == "CB:F7:80:18:BF:51"
    assert anchor.parse_lescan_mac("LE Scan ...") is None
    assert anchor.parse_lescan_mac("Set scan parameters failed: Input/output error") is None


def test_metric_payload_matches_contract_and_never_contains_addresses():
    window = datetime(2026, 12, 25, 10, 0, tzinfo=timezone.utc)
    payload = anchor.build_metric(
        "anchor_1", "zone_a", window,
        ble_healthy=True, ble_count=17,
    )
    Metric.model_validate(payload)
    assert payload["window_start"] == "2026-12-25T10:00:00Z"
    assert payload["wifi_healthy"] is False and payload["wifi_count"] is None
    assert payload["ble_healthy"] is True and payload["ble_count"] == 17
    assert uuid.UUID(payload["event_id"]).version == 4
    encoded = json.dumps(payload).lower()
    for mac in ("76:4c:00:5b:c2:ee", "aabbccddeeff", "aa:bb:cc:dd:ee:ff"):
        assert mac not in encoded


def test_scanner_dedupes_salted_digests_and_rotates_salt():
    scanner = anchor.BleScanner("hci0")
    address = bytes.fromhex("764c005bc2ee")
    scanner.observe(address)
    scanner.observe(address)
    assert len(scanner._seen) == 1
    first_key = next(iter(scanner._seen))
    assert first_key != address and len(first_key) == 32
    scanner.rotate_salt()
    scanner.observe(address)
    assert len(scanner._seen) == 2
    assert first_key in scanner._seen
    assert anchor.SALT_ROTATE_SECONDS == 900


def test_ble_scanner_stops_hcitool_with_sigint():
    class Proc:
        sent = None

        def poll(self):
            return 0 if self.sent else None

        def send_signal(self, signum):
            self.sent = signum

    class Thread:
        def join(self, timeout):
            pass

    scanner = anchor.BleScanner("hci0")
    scanner._proc = Proc()
    scanner._thread = Thread()
    scanner.stop()
    assert scanner._proc.sent == signal.SIGINT


def test_pi5_unit_lets_scanner_finish_shutdown():
    unit = (Path(__file__).resolve().parents[1] / "deploy" / "campussafe-anchor.service").read_text()
    assert "KillMode=mixed" in unit


def test_pi4_unit_and_installer_use_direct_hci_scanner():
    root = Path(__file__).resolve().parents[1]
    unit = (root / "deploy" / "campussafe-anchor-2.service").read_text()
    installer = (root / "tools" / "deploy_pi4.py").read_text()
    assert "KillMode=mixed" in unit
    assert "AF_BLUETOOTH" in unit
    assert '"ANCHOR_BLE_SOURCE=hci"' in installer
    assert '"ANCHOR_BLE_SOURCE=bluez-observer"' not in installer
    assert "fullbus-sensor is active or enabled" in installer


def test_bluez_observer_counts_without_starting_discovery():
    observer = anchor.BluezObserver("hci0")
    observer._ready = True
    observer._on_properties_changed(
        "org.bluez.Adapter1", {"Discovering": True}, [], path="/org/bluez/hci0"
    )
    path = "/org/bluez/hci0/dev_76_4C_00_5B_C2_EE"
    observer._on_properties_changed("org.bluez.Device1", {"RSSI": -60}, [], path=path)
    observer._on_properties_changed("org.bluez.Device1", {"RSSI": -58}, [], path=path)
    observer._on_properties_changed(
        "org.bluez.Device1", {"RSSI": -54}, [],
        path="/org/bluez/hci1/dev_76_4C_00_5B_C2_EE",
    )
    assert observer.summary() == (True, 1)
    assert observer.summary() == (True, 0)
    observer._on_properties_changed(
        "org.bluez.Adapter1", {"Discovering": False}, [], path="/org/bluez/hci0"
    )
    assert observer.summary() == (False, None)
    assert anchor.bluez_device_address(path, "hci0") == bytes.fromhex("764c005bc2ee")
    assert anchor.bluez_device_address(path, "hci1") is None
    assert anchor.bluez_device_address("/org/bluez/hci0/invalid", "hci0") is None


def test_remote_mqtt_requires_a_verified_tls_ca(monkeypatch):
    monkeypatch.setenv("ANCHOR_MQTT_HOST", "100.78.102.3")
    monkeypatch.delenv("ANCHOR_MQTT_CA_FILE", raising=False)
    assert anchor.main() == 2


def test_health_payload_matches_contract():
    payload = anchor.build_health("anchor_1")
    Health.model_validate(payload)
    assert payload["online"] is True
    assert payload["node_id"] == "anchor_1"
    assert payload["timestamp"].endswith("Z")
