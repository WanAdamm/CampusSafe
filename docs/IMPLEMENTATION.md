# CampusSafe — Implementation Plan

**Project type:** University-assignment prototype with an on-field simulation  
**Source:** [CampusSafe proposal](CampusSafe_%20Infrastructure-Only%20IoT%20Safety%20%26%20Heatmap%20System%20Proposal.pdf)  
**Status:** Planned; this is not an operational emergency service.

CampusSafe will demonstrate a three-zone IoT safety system using real sensor readings. A tester can trigger a **drill** SOS from a phone or a fixed call post; a project-team operator can view and act on it in a live dashboard. Approved Wi-Fi and BLE observations will drive an experimental activity heatmap. No alert is routed to Jabatan Keselamatan USM, and every SOS interface must say **“DRILL — not monitored for emergencies.”**

## Scope

| Component | Assignment deliverable |
| --- | --- |
| Raspberry Pi 5 (Zone A) | Mosquitto MQTT broker, FastAPI gateway, SQLite outage buffer, Wi-Fi/BLE anchor, and dashboard host |
| Raspberry Pi 4 (Zone B) | Wi-Fi/BLE anchor, aggregate publisher, and node-health reporting |
| ESP32-S3 (Zone C) | Physical call-post button, PIR context, LED/buzzer feedback, and BLE anchor; add Wi-Fi scanning only if it does not disrupt SOS delivery |
| Phone PWA | Drill SOS using a temporary drill code and test ID, with consent-based GPS or a manually selected zone |
| Operator dashboard | Live drill incidents, surveyed zone map, node health, activity heatmap, and incident actions |
| Supabase | Named operator authentication and storage of aggregate metrics, baselines, drill incidents, and action logs |

LoRa, real security dispatch, campus-wide coverage, and passive-phone SOS trilateration are **out of scope**. The proposal's after-22:00 isolation use case remains a future deployment scenario; a daytime field test uses a clearly labeled demo window.

## Architecture and event flow

1. Anchors observe Wi-Fi/BLE traffic locally and publish **aggregate counts per radio and zone** every 60 seconds. Scanned identifiers never leave an anchor.
2. A phone submits a drill SOS over HTTPS to FastAPI. The ESP32-S3 publishes a button SOS over authenticated MQTT. The call-post PIR reading is supporting context and **never blocks a button press**.
3. FastAPI validates and deduplicates messages, saves incidents and an outbound-sync queue locally in SQLite, and broadcasts events through `/ws/dashboard`.
4. The local dashboard updates immediately. FastAPI synchronizes permitted records to Supabase when internet connectivity is available; the dashboard shows **cloud sync delayed** during an outage.
5. An operator acknowledges, dispatches, and resolves a drill incident. Each action records the operator and timestamp. Acknowledgment also sends a command to the call post.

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

Each message carries a schema version, event ID, node ID, and timestamp. Metric messages carry a zone ID, 60-second window, separate Wi-Fi/BLE counts where available, and radio-health status. They **never** contain a raw or hashed scanned identifier.

### Backend and storage

| Interface | Purpose |
| --- | --- |
| `POST /api/sos` | Accept a phone drill SOS with a valid drill code |
| `GET /api/dashboard` | Return the current incident, zone, metric, and health snapshot |
| `POST /api/incidents/{id}/acknowledge` | Record acknowledgment and send call-post feedback if applicable |
| `POST /api/incidents/{id}/dispatch` | Record a simulated patrol dispatch |
| `POST /api/incidents/{id}/resolve` | Resolve a drill incident |
| `GET /ws/dashboard` | Push authenticated live updates from FastAPI |

Maintain incidents, incident actions, aggregate metric windows, per-radio baselines, node health, and an idempotent SQLite-to-Supabase outbox. Use FastAPI's WebSocket for live updates; Supabase is for authentication and persistence, not a second realtime pipeline.

Only the FastAPI host may hold Supabase service credentials. Scanners, the ESP32, PWA, and dashboard must not receive them. Deny anonymous access to Supabase tables and authorize every incident API and WebSocket connection. Named project-team operators use Supabase Auth; phone testers use short-lived drill codes, **not** real matric numbers. An already signed-in operator may retain a brief local session during an internet outage; new sign-ins require connectivity.

## Heatmap methodology

Count distinct temporary radio observations within each **60-second, per-anchor, per-radio** window. Calibrate a separate baseline for Wi-Fi and BLE in each surveyed zone before interpreting readings. For current counts \(W\) and \(B\), and their corresponding baselines \(W_0\) and \(B_0\):

\[
\text{Activity index}
= 100 \times \frac{(W/W_0) + (B/B_0)}{2}
\]

An index of **100 means baseline radio activity, not 100 people**. Do not calculate the combined index if either radio is unhealthy or either baseline is missing or zero. Mark Zone C **partial / BLE-only** until both radios can operate there; do not treat missing Wi-Fi observations as zero.

An **experimental** isolation warning appears only when a valid index remains below **50 for 15 consecutive minutes**. Missing or stale windows interrupt the condition. The map must label the metric **activity index**, not pedestrian count or safety score: MAC randomization, scan throttling, overlapping radios, and people carrying multiple devices prevent reliable headcounts.

The call post uses its surveyed fixed position. Phone SOS uses consent-based GPS with its reported accuracy, or a tester-selected zone. If neither is available, display **location unknown**. Passive observations cannot be assumed to identify an ordinary PWA user's phone.

## Privacy, permission, and field safety

- Obtain university permission for the **specific scanning location, test period, and Supabase upload before field testing**. If permission is unavailable, demonstrate the scanners in a controlled lab with consenting test devices instead.
- Validate scanners on the bench **before the field test starts**. Check monitor-mode Wi-Fi adapter support, BLE operation, and simultaneous scanning/connectivity. Use a separate compatible Wi-Fi scanning adapter where the network interface cannot do both jobs.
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
| Heatmap | Capture per-zone/per-radio baselines and calculate the index | Live readings change the map; missing radios appear partial or unknown |
| Dashboard | Map, live feed, node health, incident lifecycle, operator controls | Named operator completes `received → acknowledged → dispatched → resolved` |
| Field simulation | Run approved, supervised tests and a brief connectivity outage | Report alert delivery, retries, radio readings, cloud resync, and limitations |

Inspect MQTT messages, SQLite records, and Supabase tables during verification to confirm that no scanned identifiers are stored. Record measured results and failures rather than claiming a production response-time guarantee.

## Budget and limitations

The proposal estimates **RM 150–250** incremental cost using existing main hardware, excluding optional LoRa. Verify the extra cost of compatible scanning adapters, field power, connectivity, enclosures, and any Supabase usage before presenting a final budget.

This prototype demonstrates **drill alerting and radio activity**, not reliable pedestrian counting, pinpoint positioning, staffed dispatch, or readiness for real emergencies.
