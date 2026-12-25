from __future__ import annotations

import json
import sqlite3
import threading
from datetime import datetime, timedelta, timezone
from pathlib import Path
from uuid import uuid4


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
        baselines = {x["zone_id"]: x for x in self.list("baseline")}
        zones = {}
        for zone in ("zone_a", "zone_b", "zone_c"):
            windows = sorted(
                (m for m in metrics if m["zone_id"] == zone),
                key=lambda m: m["window_start"],
                reverse=True,
            )
            latest = windows[0] if windows else None
            baseline = baselines.get(zone, {})
            current = (
                latest is not None
                and -timedelta(seconds=30)
                <= now - datetime.fromisoformat(latest["window_start"])
                < timedelta(minutes=3)
            )
            index = self._index(latest, baseline) if current else None
            partial = (
                current
                and latest["ble_healthy"]
                and latest["ble_count"] is not None
                and not latest["wifi_healthy"]
            )
            isolated = False
            if index is not None and len(windows) >= 15:
                recent = windows[:15]
                timestamps = [datetime.fromisoformat(m["window_start"]) for m in recent]
                isolated = all(
                    (timestamps[i] - timestamps[i + 1] == timedelta(minutes=1))
                    for i in range(14)
                ) and all(
                    (value := self._index(m, baseline)) is not None and value < 50
                    for m in recent
                )
            zones[zone] = {
                "latest": latest if current else None,
                "status": "unknown" if not current else "partial" if partial else
                "ready" if index is not None else "insufficient_data",
                "activity_index": round(index, 1) if index is not None else None,
                "experimental_isolation": isolated,
            }
        return {
            "label": "DRILL — not monitored for emergencies",
            "incidents": [i for i in self.list("incident") if i["state"] != "resolved"],
            "zones": zones,
            "nodes": [
                {**node, "fresh": node["online"] and
                 now - datetime.fromisoformat(node["last_seen"]) < timedelta(minutes=3)}
                for node in self.list("health")
            ],
            "cloud_sync_delayed": bool(self.pending(1)),
        }

    @staticmethod
    def _index(metric: dict | None, baseline: dict) -> float | None:
        if (
            metric is None
            or not metric["wifi_healthy"]
            or not metric["ble_healthy"]
            or metric["wifi_count"] is None
            or metric["ble_count"] is None
            or not baseline.get("wifi")
            or not baseline.get("ble")
        ):
            return None
        return 50 * (
            metric["wifi_count"] / baseline["wifi"]
            + metric["ble_count"] / baseline["ble"]
        )
