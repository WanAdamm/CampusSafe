from pathlib import Path


def test_maker_feather_wiring_keeps_pir_and_sos_on_separate_pins():
    root = Path(__file__).resolve().parents[2]
    firmware = (root / "firmware/call_post/main/main.c").read_text()
    guide = (root / "firmware/call_post/README.md").read_text()
    # Cytron Maker Feather AIoT S3: D4 = A4 = GPIO4; A3 = GPIO5; A2 = GPIO6.
    assert "#define PIR_PIN GPIO_NUM_4" in firmware
    assert "#define SOS_PIN GPIO_NUM_5" in firmware
    assert "#define LED_PIN GPIO_NUM_6" in firmware
    assert "#define VP_ENABLE_PIN GPIO_NUM_11" in firmware
    assert "gpio_set_level(VP_ENABLE_PIN, 1)" in firmware
    assert "button lead has been moved from **A4 to A3 (GPIO5)**" in guide


def test_hotspot_probe_cannot_publish_a_drill_sos():
    root = Path(__file__).resolve().parents[2]
    probe = (root / "firmware/call_post/probe/main/main.c").read_text()
    assert "connect(fd, address->ai_addr, address->ai_addrlen)" in probe
    assert "esp_mqtt_client_publish" not in probe
    assert "campussafe/sos/" not in probe


def test_zone_c_ble_metric_is_aggregated_and_relayed():
    root = Path(__file__).resolve().parents[2]
    firmware = (root / "firmware/call_post/main/main.c").read_text()
    acl = (root / "backend/deploy/mosquitto-gcp.acl.example").read_text()
    bridge = (root / "backend/deploy/mosquitto-gcp-bridge.conf.example").read_text()
    assert "mbedtls_md_hmac" in firmware
    assert "ble_used = 0;" in firmware
    assert "esp_mqtt_client_enqueue(mqtt, METRIC_TOPIC" in firmware
    assert "topic write campussafe/metrics/zone_c" in acl
    assert "topic read campussafe/metrics/zone_c" in acl
    assert "topic campussafe/metrics/zone_c in 1" in bridge
