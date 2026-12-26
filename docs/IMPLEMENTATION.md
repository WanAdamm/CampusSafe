# CampusSafe — Implementation Plan

**Project type:** University-assignment prototype with an on-field simulation  
**Source:** [CampusSafe proposal](CampusSafe_%20Infrastructure-Only%20IoT%20Safety%20%26%20Heatmap%20System%20Proposal.pdf)  
**Status:** Gateway, operator dashboard, phone drill PWA, and Zone A/B BLE anchors implemented in [`backend/campussafe`](../backend/campussafe). The Pi 4 observer shares an existing BlueZ discovery without changing the FullBus sensor. Wi-Fi monitoring is removed. A separate GCP TLS MQTT relay and Pi 5 Zone C bridge are provisioned. The ESP32-S3 call-post firmware and its guide are in [`firmware/call_post`](../firmware/call_post/README.md); it has been built and flashed with passive BLE scanning. The Pi 5 received its health heartbeat and a real Zone C metric for a completed 60-second window (`ble_healthy: true`, aggregate `ble_count: 43`, December 25, 2026, 15:20 UTC). **Button/PIR/LED and receipt/acknowledgment feedback have not been physically tested.** The cloud relay requires internet. This is not an operational emergency service.

CampusSafe will demonstrate a three-zone IoT safety system using real sensor readings. A tester can trigger a **drill** SOS from a phone or a fixed call post; a project-team operator can view and act on it in a live dashboard. Approved BLE observations will drive an experimental activity index, not a headcount or mapped heatmap. No alert is routed to Jabatan Keselamatan USM, and every SOS interface must say **“DRILL — not monitored for emergencies.”**

## Scope

| Component | Assignment deliverable |
| --- | --- |
| Raspberry Pi 5 (Zone A) | Mosquitto MQTT broker, FastAPI gateway, SQLite outage buffer, BLE anchor, and dashboard host |
| Raspberry Pi 4 (Zone B) | BLE observer, aggregate publisher, and node-health reporting |
| ESP32-S3 (Zone C) | Physical call-post button, PIR context, LED feedback, and passive BLE scanning; physical SOS path still needs a drill |
| Phone PWA | Drill SOS using a temporary drill code and test ID, with consent-based GPS or a manually selected zone |
| Operator dashboard | Live drill incidents, locally bundled USM Main Campus map, node health, per-zone activity readings, and incident actions |
| Supabase | Named operator authentication and storage of aggregate metrics, baselines, drill incidents, and action logs |

LoRa, real security dispatch, campus-wide coverage, and passive-phone SOS trilateration are **out of scope**. The proposal's after-22:00 isolation use case remains a future deployment scenario; a daytime field test uses a clearly labeled demo window.

## Architecture and event flow

1. Anchors observe BLE advertisements locally and publish **aggregate counts per zone** every 60 seconds. Scanned identifiers never leave an anchor.
2. A phone submits a drill SOS over HTTPS to FastAPI. The ESP32-S3 publishes a button SOS over authenticated MQTT. The call-post PIR reading is supporting context and **never blocks a button press**.
3. FastAPI validates and deduplicates messages, saves incidents and an outbound-sync queue locally in SQLite, and broadcasts events through `/ws/dashboard`.
4. The local dashboard updates immediately. FastAPI synchronizes permitted records to Supabase when internet connectivity is available; the dashboard shows **cloud sync delayed** during an outage.
5. An operator acknowledges, dispatches, and resolves a drill incident. Each action records the operator and timestamp. Acknowledgment also sends a command to the call post.

**Implementation status:** `backend/campussafe/web/` now ships the operator dashboard (`/`) and phone PWA (`/sos`) from the FastAPI process, with self-hosted fonts, icons, CSS, and JS, a service worker that caches only the offline shell, and a public `/api/config` endpoint that exposes only the Supabase URL, publishable key, and setup booleans. The dashboard signs operators in through Supabase Auth, renders the locally bundled OpenStreetMap USM Main Campus geography with live GPS SOS markers from the existing WebSocket/polling snapshots, learns BLE baselines from prior days, and steps incidents through acknowledge → dispatch → resolve. Reports without in-campus GPS are listed beside the map, not assigned a guessed point. The phone page enforces the drill-code flow, asks for GPS only on an explicit tap, falls back to a manual zone or unknown location, and keeps one idempotent `event_id` across retries so a reconnect cannot create duplicate drills. `backend/tools/deploy_pi.py --update` replaces the app and `web/` assets on the Pi with backup/rollback, and `--configure-from-env` can merge local Supabase, operator, and drill settings into the Pi's environment file without printing them. The live Supabase sign-in, phone GPS/PWA install, and MQTT scanner paths still require supervised field verification.

The Pi 5 is a **single point of failure** for this prototype. A disconnected post may retry a queued SOS, but it must indicate **delivery unconfirmed** until the Pi 5 confirms receipt. Its feedback must distinguish **button pressed**, **server received**, and **operator acknowledged**; none of these states implies that USM security was contacted.

Use unique event IDs, MQTT QoS 1, and server-side deduplication so retries produce one incident. Store times in UTC and display them in `Asia/Kuala_Lumpur`.

### MQTT contract

```text
campussafe/sos/post_01
campussafe/metrics/zone_a
campussafe/metrics/zone_b
campussafe/metrics/zone_c
campussafe/health/<node_id>
campussafe/command/post_01
```

Each message carries a schema version, event ID, node ID, and timestamp. Metric messages carry a zone ID, 60-second window, BLE count, and health status. For API/MQTT compatibility, new anchor messages keep `wifi_count: null` and `wifi_healthy: false`; the gateway can still read older messages with Wi-Fi fields, but does not use them in its index. Messages **never** contain a raw or hashed scanned identifier.

### Backend and storage

| Interface | Purpose |
| --- | --- |
| `POST /api/sos` | Accept a phone drill SOS with a valid drill code |
| `GET /api/dashboard` | Return the current incident, zone, metric, and health snapshot |
| `POST /api/incidents/{id}/acknowledge` | Record acknowledgment and send call-post feedback if applicable |
| `POST /api/incidents/{id}/dispatch` | Record a simulated patrol dispatch |
| `POST /api/incidents/{id}/resolve` | Resolve a drill incident |
| `GET /ws/dashboard` | Push authenticated live updates from FastAPI |

Maintain incidents, incident actions, aggregate metric windows, learned BLE baselines, node health, and an idempotent SQLite-to-Supabase outbox. The legacy manual-baseline endpoint remains for compatibility; its stored values are not used for scoring. Use FastAPI's WebSocket for live updates; Supabase is for authentication and persistence, not a second realtime pipeline.

Only the FastAPI host may hold Supabase service credentials. Scanners, the ESP32, PWA, and dashboard must not receive them. Deny anonymous access to Supabase tables and authorize every incident API and WebSocket connection. Named project-team operators use Supabase Auth; phone testers use short-lived drill codes, **not** real matric numbers. An already signed-in operator may retain a brief local session during an internet outage; new sign-ins require connectivity.

## Heatmap methodology

Count distinct temporary BLE radio observations within each **60-second, per-anchor** window. For each zone and Malaysia-time hour, derive \(B_0\) from the median of the hourly medians on three distinct prior days within the last seven days. Each qualifying day/hour needs at least 30 healthy minute windows; the current day is excluded. If fewer than three qualify, or the resulting median is zero, show **Learning baseline** instead of calculating an index. For a current BLE count \(B\):

\[
\text{Activity index}
= 100 \times \frac{B}{B_0}
\]

An index of **100 means baseline BLE activity, not 100 people**. Do not calculate an index if BLE is unhealthy or its measured baseline is missing or zero. Missing BLE is unavailable, not zero. Wi-Fi is not monitored, and any historical Wi-Fi fields do not affect the BLE index.

An **experimental** isolation warning appears only when a valid index remains below **50 for 15 consecutive minutes**. Missing or stale windows interrupt the condition. Zone readings label the metric **activity index**, not pedestrian count or safety score: MAC randomization, scan throttling, overlapping radios, and people carrying multiple devices prevent reliable headcounts. No activity overlay appears on the campus map until zones have surveyed boundaries.

The call post has no surveyed fixed position yet and is shown as Zone C only, not pinned on the campus map. Phone SOS uses consent-based GPS with its reported accuracy, or a tester-selected zone. If neither is available, display **location unknown**. Passive observations cannot be assumed to identify an ordinary PWA user's phone.

## Privacy, permission, and field safety

- Obtain university permission for the **specific scanning location, test period, and Supabase upload before field testing**. If permission is unavailable, demonstrate the scanners in a controlled lab with consenting test devices instead.
- Validate BLE observation on the bench **before the field test starts** and verify scanning does not disrupt SOS delivery, network connectivity, or the Pi 4's separate FullBus services.
- Keep captured radio identifiers and salted deduplication hashes in anchor memory only. Rotate cryptographic salts every 15 minutes and discard temporary hashes after aggregation. Never transmit or persist device identifiers or individual paths.
- Use a private test network, authenticated MQTT, HTTPS, server-side validation, and role-gated dashboard actions. Do not present drill messages as real emergency requests.
- Survey the three demo zones and the call-post position before mapping them. Use permitted, locally available map geometry so an internet outage does not erase incident locations.
- Delete drill incidents and aggregate test records from local storage and Supabase after assignment evaluation. Retain only anonymized findings and screenshots needed for the report.

## Build and verification sequence

| Phase | Implementation | Evidence of completion |
| --- | --- | --- |
| Bench gateway | Pi 5 broker, FastAPI, SQLite buffer, private network, Supabase sync | A test event appears locally and syncs to Supabase |
| Call post | ESP32 button, PIR, retries, distinct feedback states, downlink acknowledgment | One press produces one drill incident even without PIR activity |
| Phone PWA | Drill-code form, GPS permission, manual-zone fallback, delivery status | SOS works both with and without GPS permission |
| Anchors | Validate radios; implement volatile deduplication, aggregates, and health | Intended scanners produce live readings before field testing |
| Activity | Learn per-zone BLE baselines from three comparable prior days | Live BLE readings change; missing BLE appears unavailable; no geographic overlay without surveyed zone boundaries |
| Dashboard | Map, live feed, node health, incident lifecycle, operator controls | Named operator completes `received → acknowledged → dispatched → resolved` |
| Field simulation | Run approved, supervised tests and a brief connectivity outage | Report alert delivery, retries, radio readings, cloud resync, and limitations |

Inspect MQTT messages, SQLite records, and Supabase tables during verification to confirm that no scanned identifiers are stored. Record measured results and failures rather than claiming a production response-time guarantee.

## Budget and limitations

The proposal estimates **RM 150–250** incremental cost using existing main hardware, excluding optional LoRa. Verify field power, connectivity, enclosures, and any Supabase usage before presenting a final budget; Wi-Fi scanning adapters are not part of the current scope.

This prototype demonstrates **drill alerting and radio activity**, not reliable pedestrian counting, pinpoint positioning, staffed dispatch, or readiness for real emergencies.
