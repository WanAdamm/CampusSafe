# CampusSafe — Implementation Plan

**Project type:** University-assignment prototype with an on-field simulation  
**Source:** [CampusSafe proposal](CampusSafe_%20Infrastructure-Only%20IoT%20Safety%20%26%20Heatmap%20System%20Proposal.pdf)  
**Status (2 January 2027):** Gateway, operator dashboard, phone SOS PWA, optional shuttle overlay, and Zone A/B/C BLE telemetry are implemented in [`backend/campussafe`](../backend/campussafe). The Pi 4 Zone B anchor runs its own direct HCI BLE scan; the separate FullBus `fullbus-sensor` service is stopped and disabled. Other FullBus services and both network uplinks remain in place. Wi-Fi monitoring is removed. A separate GCP TLS MQTT relay and Pi 5 Zone C bridge are provisioned; the ESP32-S3 call-post firmware in [`firmware/call_post`](../firmware/call_post/README.md) is built and flashed with passive BLE scanning and has delivered health and aggregate Zone C telemetry to the Pi 5. **Physical button/PIR/LED and receipt/acknowledgment behavior, live operator sign-in, phone GPS/PWA flow, and full outage/resync remain unverified in the field.** The cloud relay requires internet.

**Current deployment check (2 January 2027):** On the Pi 5, `campussafe`, `mosquitto`, and `campussafe-anchor` are active. On the Pi 4, `campussafe-anchor-2` is active using `hcitool -i hci0 lescan --passive --duplicates`; the latest verified full window was healthy (`BLE 64`, window `2027-01-02T03:27:00Z`). `fullbus-sensor` is inactive and disabled, while `fullbus-gateway`, `fullbus-cloud`, and `fullbus-ap` remain active. Automated tests pass: backend **39/39**, dashboard **14/14**.

CampusSafe is a three-zone IoT safety system using real sensor readings. A user can send an SOS from a phone or a fixed call post; an operator can view and act on it in a live dashboard. Approved BLE observations drive an experimental activity index, not a headcount or mapped heatmap.

## Scope

| Component | Assignment deliverable |
| --- | --- |
| Raspberry Pi 5 (Zone A) | Mosquitto MQTT broker, FastAPI gateway, SQLite outage buffer, BLE anchor, and dashboard host |
| Raspberry Pi 4 (Zone B) | BLE scanner, aggregate publisher, and node-health reporting |
| ESP32-S3 (Zone C) | Physical call-post button, PIR context, LED feedback, and passive BLE scanning; physical SOS path still needs a drill |
| Phone PWA | Anonymous SOS with consent-based GPS or a manually selected zone |
| Operator dashboard | Live drill incidents, locally bundled USM Main Campus map, node health, per-zone activity readings, and incident actions |
| Supabase | Named operator authentication and storage of aggregate metrics, baselines, drill incidents, and action logs |

LoRa, real security dispatch, campus-wide coverage, and passive-phone SOS trilateration are **out of scope**. The proposal's after-22:00 isolation use case remains a future deployment scenario; a daytime field test uses a clearly labeled demo window.

## Architecture and event flow

1. Anchors observe BLE advertisements locally and publish **aggregate counts per zone** every 60 seconds. Scanned identifiers never leave an anchor.
2. A phone submits a drill SOS over HTTPS to FastAPI. The ESP32-S3 publishes a button SOS over authenticated MQTT. The call-post PIR reading is supporting context and **never blocks a button press**.
3. FastAPI validates and deduplicates messages, saves incidents and an outbound-sync queue locally in SQLite, and broadcasts events through `/ws/dashboard`.
4. The local dashboard updates immediately. FastAPI synchronizes permitted records to Supabase when internet connectivity is available; the dashboard shows **cloud sync delayed** during an outage.
5. An operator acknowledges, dispatches, and resolves a drill incident. Each action records the operator and timestamp. Acknowledgment also sends a command to the call post.

**Implementation status:** `backend/campussafe/web/` ships the operator dashboard (`/`) and phone SOS PWA (`/sos`) from the FastAPI process, with self-hosted fonts, icons, CSS, and JS, a service worker that caches only the `/sos` app shell, and a public `/api/config` endpoint that exposes only the Supabase URL, publishable key, and setup booleans. The dashboard signs operators in through Supabase Auth, renders the locally bundled OpenStreetMap USM Main Campus geography with live GPS SOS markers from the existing WebSocket/polling snapshots, shows BLE-only zone readings, a 10-minute BLE average chart, current healthy-window BLE activity halos, seeded operator-placed device pins, an optional separate Shuttles layer, and steps incidents through acknowledge → dispatch → resolve. Reports without in-campus GPS are listed beside the map, not assigned a guessed point. The phone page accepts anonymous SOS submissions protected by a per-IP rate limit, asks for GPS only on an explicit tap, falls back to a manual zone or unknown location, and keeps one idempotent `event_id` across retries so a reconnect cannot create duplicate alerts. `backend/tools/deploy_pi.py --update` replaces the app and `web/` assets on the Pi with backup/rollback, and `--configure-from-env` can merge local Supabase and operator settings into the Pi's environment file without printing them. `backend/tools/deploy_pi4.py` is the first-install-only Zone B setup and refuses to run while `fullbus-sensor` is active or enabled. Zone A/B/C aggregate telemetry has reached the Pi 5; live operator sign-in, phone GPS/PWA install, the physical call post, and outage/resync still require field verification.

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
| `GET /api/config` | Public runtime config: service label, Supabase URL/publishable key, setup booleans, and server time; never secrets |
| `POST /api/sos` | Accept an anonymous phone SOS, rate-limited per IP and deduplicated by `event_id` |
| `GET /api/dashboard` | Return the authenticated snapshot: incidents, zones, history, baselines, device pins, node health, cloud-sync state, and optional shuttle state |
| `PUT /api/pins/{node_id}` / `DELETE /api/pins/{node_id}` | Save or remove an operator-placed device pin within the campus boundary |
| `POST /api/baselines/{zone_id}` | Legacy manual-baseline endpoint; stored values do not affect automatic BLE scoring |
| `POST /api/incidents/{id}/acknowledge` | Record acknowledgment and send call-post feedback if applicable |
| `POST /api/incidents/{id}/dispatch` | Record a simulated patrol dispatch |
| `POST /api/incidents/{id}/resolve` | Resolve an incident |
| `GET /ws/dashboard` | Push authenticated live updates from FastAPI |

Maintain incidents, incident actions, aggregate metric windows, learned BLE baselines, node health, operator-placed device pins, and an idempotent SQLite-to-Supabase outbox. Seeded device pins for the three nodes are operator-placed approximations, not surveyed or GPS-verified positions. Shuttle feed state is in-memory only, is never stored or synced to Supabase, and never feeds SOS or incident logic. Use FastAPI's WebSocket for live updates; Supabase is for authentication and persistence, not a second realtime pipeline.

Only the FastAPI host may hold Supabase service credentials and approved shuttle-feed credentials. Scanners, the ESP32, PWA, and dashboard must not receive them. Deny anonymous access to Supabase tables and authorize every incident API and WebSocket connection. Named project-team operators use Supabase Auth; phone SOS submissions are anonymous and rate-limited per IP. An already signed-in operator may retain a brief local session during an internet outage; new sign-ins require connectivity.

## Heatmap methodology

Count distinct temporary BLE radio observations within each **60-second, per-anchor** window. For each zone and Malaysia-time hour, derive \(B_0\) from the median of the hourly medians on three distinct prior days within the last seven days. Each qualifying day/hour needs at least 30 healthy minute windows; the current day is excluded. If fewer than three qualify, or the resulting median is zero, show **Learning baseline** instead of calculating an index. For a current BLE count \(B\):

\[
\text{Activity index}
= 100 \times \frac{B}{B_0}
\]

An index of **100 means baseline BLE activity, not 100 people**. Do not calculate an index if BLE is unhealthy or its measured baseline is missing or zero. Missing BLE is unavailable, not zero. Wi-Fi is not monitored, and any historical Wi-Fi fields do not affect the BLE index.

An **experimental** isolation warning appears only when a valid index remains below **50 for 15 consecutive minutes**. Missing or stale windows interrupt the condition. Zone readings label the metric **activity index**, not pedestrian count or safety score: MAC randomization, scan throttling, overlapping radios, and people carrying multiple devices prevent reliable headcounts. The dashboard may show a BLE activity halo around a saved device pin only for that zone's latest current healthy 60-second window; stale, missing, or unhealthy windows show no halo, and halo colour scales to the highest current zone count. These markers are not a coverage heatmap. No zone-wide geographic overlay appears until zones have surveyed boundaries.

Seeded operator-placed device pins for `anchor_1`, `anchor_2`, and `post_01` mark approximate device locations on the bundled campus map; they are not surveyed or GPS-verified and are editable by operators. Phone SOS uses consent-based GPS with its reported accuracy, or a tester-selected zone. If neither is available, display **location unknown**. Passive observations cannot be assumed to identify an ordinary PWA user's phone.

## Privacy, permission, and field safety

- Obtain university permission for the **specific scanning location, test period, and Supabase upload before field testing**. If permission is unavailable, demonstrate the scanners in a controlled lab with consenting test devices instead.
- Validate BLE observation on the bench **before the field test starts** and verify scanning does not disrupt SOS delivery, network connectivity, or the Pi 4's remaining FullBus services. Only one process should scan `hci0`; keep `fullbus-sensor` disabled while the Zone B anchor owns the radio.
- Keep captured radio identifiers and salted deduplication hashes in anchor memory only. Rotate cryptographic salts every 15 minutes and discard temporary hashes after aggregation. Never transmit or persist device identifiers or individual paths.
- Use a private test network, authenticated MQTT, HTTPS, server-side validation, per-IP SOS rate limiting, and role-gated dashboard actions.
- Survey the three demo zones and the call-post position before mapping them. Use permitted, locally available map geometry so an internet outage does not erase incident locations.
- Delete drill incidents and aggregate test records from local storage and Supabase after assignment evaluation. Retain only anonymized findings and screenshots needed for the report.

## Build and verification sequence

| Phase | Implementation | Current state | Remaining verification |
| --- | --- | --- | --- |
| Bench gateway | Pi 5 Mosquitto broker, FastAPI, SQLite buffer, tailnet Serve, Supabase sync, GCP TLS relay/bridge | Deployed and active; `/healthz` reports `running`/`live`; aggregate telemetry reaches Pi 5; automated tests pass | Run a supervised outage/retry and live Supabase resync check |
| Call post | ESP32-S3 button, PIR, LED/feedback states, NVS SOS retries, passive BLE and health telemetry | Firmware built and flashed; health and Zone C aggregate BLE metric verified through the relay | Physically test button, PIR, LED, receipt/acknowledgment feedback, and retries |
| Phone PWA | Anonymous SOS form, GPS permission, manual-zone/unknown fallback, receipt status, offline `/sos` shell | Implemented and covered by automated tests | Supervised phone install, GPS and no-GPS checks |
| Anchors | Pi 5 Zone A and Pi 4 Zone B direct HCI scans; ESP32 Zone C BLE; salted in-memory dedupe and aggregate counts only | Zone A and Zone B active and healthy; Zone C aggregate telemetry received; `fullbus-sensor` disabled on Pi 4 | Permissioned field scan and coverage validation |
| Activity | BLE-only baseline from three qualifying prior days; experimental isolation warning; device-pin halos | Implemented and dashboard-tested; seeded pins present | Accumulate live qualifying days and validate readings; retain no geographic coverage claim |
| Dashboard | Bundled map, live SOS feed, device pins, BLE history/halos, optional Shuttles layer, incident lifecycle, Supabase sign-in | Implemented with backend and dashboard automated tests; operator auth tested locally | Completed supervised operator `received → acknowledged → dispatched → resolved` drill with real sign-in |
| Field simulation | Approved, supervised tests and a brief connectivity outage | System deployed with live A/B/C telemetry; full scenario not yet run | Report alert delivery, retries, radio readings, cloud resync, and limitations |

Inspect MQTT messages, SQLite records, and Supabase tables during verification to confirm that no scanned identifiers are stored. Record measured results and failures rather than claiming a production response-time guarantee.

## Budget and limitations

The proposal estimates **RM 150–250** incremental cost using existing main hardware, excluding optional LoRa. Verify field power, connectivity, enclosures, and any Supabase usage before presenting a final budget; Wi-Fi scanning adapters are not part of the current scope.

CampusSafe provides **SOS alerting and radio activity**, not reliable pedestrian counting or pinpoint positioning.
