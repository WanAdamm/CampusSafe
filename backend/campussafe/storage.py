from __future__ import annotations

import json
import sqlite3
import threading
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from pathlib import Path
from statistics import median
from uuid import uuid4


NODE_ZONES = {"anchor_1": "zone_a", "anchor_2": "zone_b", "post_01": "zone_c"}
ZONE_IDS = ("zone_a", "zone_b", "zone_c")
MYT = timezone(timedelta(hours=8))  # Malaysia has no daylight-saving transitions.


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


class Store:
    """Local source of truth and idempotent cloud-sync outbox."""

    def __init__(self, path: str):
        if path != ":memory:":
            Path(path).parent.mkdir(parents=True, exist_ok=True)
        self.db = sqlite3.connect(path, check_same_thread=False)
        self.db.execute("PRAGMA journal_mode=WAL")
        self.lock = threading.RLock()
        with self.db:
            self.db.executescript(
                """
                CREATE TABLE IF NOT EXISTS records (
                    kind TEXT NOT NULL,
                    key TEXT NOT NULL,
                    data TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    PRIMARY KEY (kind, key)
                );
                CREATE TABLE IF NOT EXISTS seen_events (
                    event_id TEXT PRIMARY KEY
                );
                CREATE TABLE IF NOT EXISTS outbox (
                    kind TEXT NOT NULL,
                    key TEXT NOT NULL,
                    data TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    PRIMARY KEY (kind, key)
                );
                """
            )

    def close(self):
        self.db.close()

    def put(self, kind: str, key: str, data: dict, event_id: str | None = None) -> bool:
        with self.lock, self.db:
            if event_id:
                inserted = self.db.execute(
                    "INSERT OR IGNORE INTO seen_events (event_id) VALUES (?)", (event_id,)
                )
                if inserted.rowcount == 0:
                    return False
            self._write(kind, key, data)
        return True

    def _write(self, kind: str, key: str, data: dict):
        raw = json.dumps(data, separators=(",", ":"), sort_keys=True)
        now = utc_now()
        for table in ("records", "outbox"):
            self.db.execute(
                f"""INSERT INTO {table} (kind, key, data, updated_at)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(kind, key) DO UPDATE SET
                  data=excluded.data, updated_at=excluded.updated_at""",
                (kind, key, raw, now),
            )

    def get(self, kind: str, key: str) -> dict | None:
        with self.lock:
            row = self.db.execute(
                "SELECT data FROM records WHERE kind=? AND key=?", (kind, key)
            ).fetchone()
        return json.loads(row[0]) if row else None

    def list(self, kind: str) -> list[dict]:
        with self.lock:
            rows = self.db.execute(
                "SELECT data FROM records WHERE kind=? ORDER BY updated_at DESC", (kind,)
            ).fetchall()
        return [json.loads(row[0]) for row in rows]

    def pending(self, limit: int = 50) -> list[tuple[str, str, str, str]]:
        with self.lock:
            return self.db.execute(
                "SELECT kind, key, data, updated_at FROM outbox ORDER BY updated_at LIMIT ?",
                (limit,),
            ).fetchall()

    def pending_count(self) -> int:
        with self.lock:
            return self.db.execute("SELECT COUNT(*) FROM outbox").fetchone()[0]

    def synced(self, kind: str, key: str, data: str, updated_at: str):
        # An older cloud response must never delete a newly updated outbox entry.
        with self.lock, self.db:
            self.db.execute(
                "DELETE FROM outbox WHERE kind=? AND key=? AND data=? AND updated_at=?",
                (kind, key, data, updated_at),
            )

    def transition(self, incident_id: str, before: str, after: str, action: str,
                   operator: str) -> dict | None:
        with self.lock, self.db:
            incident = self.get("incident", incident_id)
            if not incident:
                return None
            if incident["state"] != before:
                raise ValueError(f"Incident must be {before} first")
            incident["state"] = after
            incident["updated_at"] = utc_now()
            self._write("incident", incident_id, incident)
            self._write("action", str(uuid4()), {
                "incident_id": incident_id, "action": action,
                "operator": operator, "timestamp": incident["updated_at"],
            })
            return incident

    def snapshot(self) -> dict:
        now = datetime.now(timezone.utc)
        metrics = self.list("metric")
        zones = {}
        for zone in ZONE_IDS:
            windows = sorted(
                (m for m in metrics if m["zone_id"] == zone),
                key=lambda m: m["window_start"],
                reverse=True,
            )
            latest = windows[0] if windows else None
            observed = defaultdict(list)
            for metric in windows:
                if metric.get("ble_healthy") and metric.get("ble_count") is not None:
                    local = datetime.fromisoformat(metric["window_start"]).astimezone(MYT)
                    observed[(local.date(), local.hour)].append(metric["ble_count"])
            baseline_cache = {}

            def baseline_at(window):
                local = datetime.fromisoformat(window["window_start"]).astimezone(MYT)
                key = (local.date(), local.hour)
                if key not in baseline_cache:
                    daily = [
                        median(values)
                        for days_ago in range(1, 8)
                        if len(values := observed.get((local.date() - timedelta(days=days_ago), local.hour), [])) >= 30
                    ]
                    value = median(daily) if len(daily) >= 3 else None
                    baseline_cache[key] = (
                        {"zone_id": zone, "wifi": None, "ble": value}
                        if value is not None and value > 0 else None
                    )
                return baseline_cache[key]

            current = (
                latest is not None
                and -timedelta(seconds=30)
                <= now - datetime.fromisoformat(latest["window_start"])
                < timedelta(minutes=3)
            )
            baseline = baseline_at(latest) if latest else None
            index = self._index(latest, baseline) if current else None
            isolated = False
            if index is not None and len(windows) >= 15:
                recent = windows[:15]
                timestamps = [datetime.fromisoformat(m["window_start"]) for m in recent]
                isolated = all(
                    (timestamps[i] - timestamps[i + 1] == timedelta(minutes=1))
                    for i in range(14)
                ) and all(
                    (value := self._index(m, baseline_at(m))) is not None and value < 50
                    for m in recent
                )
            history = []
            for metric in reversed(windows[:30]):
                value = self._index(metric, baseline_at(metric))
                history.append({
                    "window_start": metric["window_start"],
                    "activity_index": round(value, 1) if value is not None else None,
                    "wifi_count": metric.get("wifi_count"),
                    "ble_count": metric.get("ble_count"),
                    "wifi_healthy": metric.get("wifi_healthy", False),
                    "ble_healthy": metric.get("ble_healthy", False),
                })
            zones[zone] = {
                "latest": latest if current else None,
                "status": "unknown" if not current else
                "ready" if index is not None else "insufficient_data",
                "activity_index": round(index, 1) if index is not None else None,
                "experimental_isolation": isolated,
                "baseline": baseline,
                "history": history,
            }

        health = {node["node_id"]: node for node in self.list("health")}
        nodes = []
        for node_id, zone in NODE_ZONES.items():
            node = health.get(node_id)
            if node is None:
                nodes.append({
                    "node_id": node_id, "zone_id": zone, "online": False,
                    "fresh": False, "last_seen": None,
                })
            else:
                fresh = node["online"] and (
                    now - datetime.fromisoformat(node["last_seen"]) < timedelta(minutes=3)
                )
                nodes.append({**node, "zone_id": zone, "fresh": fresh})

        incidents = [i for i in self.list("incident") if i["state"] != "resolved"]
        incidents.sort(key=lambda i: i.get("created_at", ""), reverse=True)
        pending = self.pending_count()
        return {
            "label": "DRILL — not monitored for emergencies",
            "generated_at": utc_now(),
            "incidents": incidents,
            "zones": zones,
            "nodes": nodes,
            "cloud_sync_delayed": pending > 0,
            "cloud_sync_pending": pending,
        }

    @staticmethod
    def _index(metric: dict | None, baseline: dict | None) -> float | None:
        if (
            metric is None
            or not metric["ble_healthy"]
            or metric["ble_count"] is None
            or not baseline or not baseline.get("ble")
        ):
            return None
        return 100 * metric["ble_count"] / baseline["ble"]
