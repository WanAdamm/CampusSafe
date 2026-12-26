from datetime import datetime, timedelta, timezone

from campussafe.storage import MYT, Store


def test_baseline_uses_three_prior_local_days_and_ignores_manual_values():
    store = Store(":memory:")
    now = datetime.now(timezone.utc).replace(second=0, microsecond=0)
    hour = now.astimezone(MYT).replace(minute=0)
    try:
        store.put("baseline", "zone_a", {"zone_id": "zone_a", "ble": 999, "wifi": 99})

        def window(day, minute, count, healthy=True, hour_offset=0):
            local = hour - timedelta(days=day) + timedelta(hours=hour_offset, minutes=minute)
            start = local.astimezone(timezone.utc).isoformat()
            store.put("metric", f"zone_a:{start}", {
                "zone_id": "zone_a", "window_start": start,
                "ble_count": count if healthy else None, "ble_healthy": healthy,
                "wifi_count": None, "wifi_healthy": False,
            })

        # A different hour, the current day and a manual baseline cannot bootstrap scoring.
        for minute in range(30):
            window(1, minute, 500, hour_offset=-1)
        for day, count in ((1, 10), (2, 20)):
            for minute in range(30):
                window(day, minute, count)
        window(0, now.astimezone(MYT).minute, 10)
        zone = store.snapshot()["zones"]["zone_a"]
        assert zone["baseline"] is None
        assert zone["activity_index"] is None
        assert not zone["experimental_isolation"]

        for minute in range(29):
            window(3, minute, 30)
        assert store.snapshot()["zones"]["zone_a"]["baseline"] is None
        window(3, 29, 30, healthy=False)
        assert store.snapshot()["zones"]["zone_a"]["baseline"] is None
        window(3, 29, 30)
        zone = store.snapshot()["zones"]["zone_a"]
        assert zone["baseline"]["ble"] == 20
        assert zone["baseline"]["wifi"] is None
        assert zone["activity_index"] == 50
        assert zone["status"] == "ready"

        # Rolling window: an older day is never used, even with many readings.
        for minute in range(30):
            window(8, minute, 1000)
        assert store.snapshot()["zones"]["zone_a"]["baseline"]["ble"] == 20
        for minute in range(30):
            window(1, minute, 40)
        zone = store.snapshot()["zones"]["zone_a"]
        assert zone["baseline"]["ble"] == 30
        assert zone["activity_index"] == round(100 * 10 / 30, 1)
    finally:
        store.close()


def test_zero_baseline_is_not_invented():
    store = Store(":memory:")
    now = datetime.now(timezone.utc).replace(second=0, microsecond=0)
    hour = now.astimezone(MYT).replace(minute=0)
    try:
        for day in (1, 2, 3):
            for minute in range(30):
                start = (hour - timedelta(days=day) + timedelta(minutes=minute)).astimezone(timezone.utc).isoformat()
                store.put("metric", f"zone_b:{start}", {
                    "zone_id": "zone_b", "window_start": start,
                    "ble_count": 0, "ble_healthy": True,
                })
        current = now.isoformat()
        store.put("metric", f"zone_b:{current}", {
            "zone_id": "zone_b", "window_start": current,
            "ble_count": 2, "ble_healthy": True,
        })
        zone = store.snapshot()["zones"]["zone_b"]
        assert zone["baseline"] is None
        assert zone["activity_index"] is None
    finally:
        store.close()
