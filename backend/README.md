# CampusSafe Pi 5 gateway

This is the **drill-only gateway and web app** described in [`docs/IMPLEMENTATION.md`](../docs/IMPLEMENTATION.md). It accepts phone and call-post drill alerts, validates MQTT aggregate telemetry, maintains a local SQLite source of truth, streams a dashboard snapshot over WebSocket, and synchronizes records to Supabase. The same FastAPI process serves the operator dashboard at `/` and the phone drill PWA at `/sos` from [`campussafe/web/`](campussafe/web), with self-hosted fonts, CSS, JS, and icons so the tailnet field network needs no CDN. Separate Pi 5 and Pi 4 anchors produce approved aggregate radio observations. ESP32-S3 call-post firmware, wiring, and installation steps are in [`firmware/call_post/`](../firmware/call_post/README.md). The firmware is flashed and has delivered a health heartbeat and a real aggregate Zone C BLE count to the Pi 5; its physical button, PIR, LED, receipt, and acknowledgment paths still require a supervised drill. Nothing contacts USM security.

The Pi 5 gateway can be bootstrapped from a workstation using `python backend/tools/deploy_pi.py <pi5-tailscale-ip>` after installing `requirements-dev.txt`. That command reads `RASPBERRY_PASS` from the project-root **untracked** `.env`, verifies the Pi model, and refuses to overwrite an existing installation. It installs a **loopback-only** authenticated Mosquitto broker and gateway; it does not enable remote MQTT clients, Supabase, operator login, or phone drill codes without their separate configuration. `pi_probe.py <peer> [peer...]` provides read-only checks. `pi_expose.py <pi5-ip>` configures private Tailscale Serve only if no previous Serve configuration exists.

After the first install, `python backend/tools/deploy_pi.py <pi5-tailscale-ip> --update` safely replaces the gateway Python package and `web/` assets: it builds the replacement beside the live tree, backs up the unit file, requirements list, and environment file, restarts the service, checks `/healthz`, and rolls back on failure. It also installs or refreshes the Pi 5 anchor, preserves its existing `/etc/campussafe/anchor.env`, and provisions a separate local MQTT identity with the ACL in [`deploy/mosquitto.acl.example`](deploy/mosquitto.acl.example). Add `--configure-from-env` to deliberately merge non-empty Supabase, operator-email, and drill-code values from the workstation's git-ignored `backend/.env` into the Pi's `/etc/campussafe/gateway.env`; values are never printed, and the Pi's MQTT password, database path, and other settings are kept. Without that flag, the update preserves the Pi's existing gateway environment file.

After bootstrap, `python backend/tools/pi_smoke.py <pi5-ip>` checks `/healthz` and authenticates to the local MQTT broker **without printing its password**. The bootstrap leaves drill codes and Supabase settings blank on purpose: operator endpoints are unavailable until configured. If Tailscale Serve is unavailable, do not open port 8000 to the public network; an SSH tunnel (`ssh -L 8000:127.0.0.1:8000 wanadam@<pi5-ip>`) gives a tester access to the local API when SSH is reachable.

## Before deployment

1. Obtain permission for the field scan and for uploading aggregate test data. Validate scanner radios separately. Never ingest raw MAC addresses.
2. Identify which Tailscale peer is the **Raspberry Pi 5**; do not assume the peer name determines its model.
3. Install Python 3.11+, Mosquitto, and Tailscale on the Pi. Set the machine clock to UTC/NTP.
4. Apply the repository migrations in [`supabase/migrations`](../supabase/migrations) to the intended Supabase project. A GitHub connection alone does not prove that migrations run automatically; verify the tables exist before field use. Create named operator accounts in Supabase Auth and list their email addresses in `CAMPUSSAFE_OPERATOR_EMAILS`.
5. Install Mosquitto with per-node credentials, TLS for remote devices, and topic ACLs. [`deploy/mosquitto.conf.example`](deploy/mosquitto.conf.example) and [`deploy/mosquitto.acl.example`](deploy/mosquitto.acl.example) are templates, **not ready-to-use certificates or passwords**. The automatic Pi 5 bootstrap configures **only loopback port 1883**; provision a trusted CA and a server certificate with a hostname/IP the Pi 4 and ESP32 can verify before enabling remote port 8883. Do not expose remote MQTT beyond the approved test network or tailnet.

## Install on the Pi 5

Copy this repository to `/opt/campussafe`. With a dedicated `campussafe` user that owns `/var/lib/campussafe`, run:

```sh
python3 -m venv /opt/campussafe/.venv
/opt/campussafe/.venv/bin/python -m pip install -r /opt/campussafe/backend/requirements.txt
```

Copy [`backend/.env.example`](.env.example) to `/etc/campussafe/gateway.env`, set real values, and restrict it to the service user (`chmod 600`). Set a **short-lived drill code and expiry**; never commit the filled file. Use the local Mosquitto gateway account, Supabase project URL, publishable key (`SUPABASE_PUBLISHABLE_KEY`), and server-only secret key (`SUPABASE_SECRET_KEY`). For local runs, `Settings.from_env()` also loads `backend/.env` (git-ignored) for variables not already set in the environment; keep the secret key blank there until you add it yourself. Install [`deploy/campussafe.service`](deploy/campussafe.service) as a systemd unit, then enable it:

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now campussafe
sudo systemctl status campussafe
```

The API listens only on `127.0.0.1:8000`. To make it reachable **only within the tailnet** using Tailscale's HTTPS reverse proxy, run on the Pi:

```sh
sudo tailscale serve --bg 8000
tailscale serve status
```

Use its tailnet HTTPS name for phone/browser tests. Do **not** use Tailscale Funnel: it exposes the prototype publicly. Operator endpoints require a Supabase access token in `Authorization: Bearer <token>`. The browser WebSocket sends `{"type":"auth","access_token":"<token>"}` immediately after connecting; it receives `{"type":"dashboard","data":...}` snapshots thereafter. Existing verified operator tokens are cached for up to five minutes during a cloud outage; new operator sign-ins require Supabase. Set the Supabase values and an allowed operator email in `/etc/campussafe/gateway.env` on the Pi, then restart `campussafe`; never copy the secret key into browser or device code.

## Web app routes

| Route | Served content |
| --- | --- |
| `GET /` | Operator dashboard: Supabase password sign-in, node health, offline USM Main Campus map, zone readings and baseline entry, activity trend, live incident queue with acknowledge/dispatch/resolve, isolation watch, and cloud-sync status |
| `GET /sos` | Phone drill PWA: drill code + volunteer alias, explicit GPS permission or manual zone / unknown location, and Pi 5 receipt status |
| `GET /api/config` | Public, unauthenticated runtime config: drill label, Supabase URL and **publishable** key, setup booleans, and server time. Never includes secrets or the drill code |
| `GET /assets/*`, `/sw.js`, `/manifest.webmanifest`, `/favicon.ico` | Self-hosted fonts, styles, scripts, icons, service worker, and install manifest |

Both pages display **“DRILL — not monitored for emergencies.”** on every SOS surface. Every API call remains protected exactly as before; `/api/config` only lets the browser reach Supabase Auth and lets the login page explain what is not configured yet. The service worker caches the offline app shell only — never `/api/*` or `/ws/*` — and the phone page does not queue drills in the background. A successful phone response confirms **Pi 5 receipt**, not emergency response. The `GET /api/dashboard` snapshot keeps its existing fields and adds `generated_at`, `cloud_sync_pending`, per-zone `baseline`, recent `history` windows with computed `activity_index`, and always three expected nodes with `zone_id` and offline placeholders. Stored times stay in UTC and both web surfaces display them in Asia/Kuala_Lumpur (MYT).

The dashboard map also has a separate **Shuttle** layer with prominent route-letter markers (`A`–`E` and `T310`), route colours, and a status legend. It is disabled unless `CAMPUSSAFE_SHUTTLE_FEED_URL` is configured for an approved feed; see [Shuttle overlay](#shuttlebus-overlay-optional) below.

The dashboard map bundles USM **Main Campus, Penang** geography in [`campussafe/web/assets/usm-main-campus.json`](campussafe/web/assets/usm-main-campus.json), so no remote map service or CDN is needed. Boundary: [OpenStreetMap relation 11203707](https://www.openstreetmap.org/relation/11203707), retrieved via Nominatim on 2026-12-25; building names, building/road/pitch/water geometry: [OpenStreetMap API bounding-box extract](https://api.openstreetmap.org/api/0.6/map?bbox=100.2885,5.3519,100.3111,5.3629), retrieved on the same date. Map data © OpenStreetMap contributors, [ODbL 1.0](https://www.openstreetmap.org/copyright), credited on screen. Named landmarks appear on the map; the building finder lists all 219 named campus footprints in the bundled extract, and selecting one zooms to it. Unnamed footprints stay unnamed. The operator map is not an emergency navigation map. In-campus GPS reports are plotted from the phone's reported location (not independently verified); multiple reports at an identical coordinate share a numbered marker. Manual-zone, fixed-post, unknown and out-of-bounds reports are listed at the map edge and in the incident queue without a fabricated coordinate. Zones A–C and their nodes have no surveyed positions, so activity stays in the zone readings rather than being overlaid on the geographic map. Live markers and the list update from the existing dashboard WebSocket snapshots, without an API contract change.

## Shuttle/bus overlay (optional)

The operator map draws shuttle/bus positions on a separate, toggleable **Shuttles** layer. Each bus marker shows its route letter prominently (`A`–`E` or `T310`) with the route's colour; multiple buses on the same route are offset so their letters stay readable. Route lines come from [`campussafe/web/assets/usm-shuttle-routes.json`](campussafe/web/assets/usm-shuttle-routes.json), captured from USM Bus Tracker (`bus.usmcs.net`), which credits NimBus and Rapid Penang open data; the route line and legend state that this is not an official USM or Rapid Penang service.

No shuttle feed is enabled by default. With approval to use the NimBus locator stream for USM routes A-E, set these values in `/etc/campussafe/gateway.env` (or local `backend/.env`). Credentials belong only on the Pi gateway and are never committed, returned to the browser, or logged:

- `CAMPUSSAFE_SHUTTLE_NIMBUS_BROKER_URL` - approved MQTT endpoint, for example `wss://broker.example.org:443`.
- `CAMPUSSAFE_SHUTTLE_NIMBUS_TOPIC` - locator topic filter, for example `nimbus/locator/<locator-id>/#`.
- `CAMPUSSAFE_SHUTTLE_NIMBUS_USERNAME` and `CAMPUSSAFE_SHUTTLE_NIMBUS_PASSWORD` - approved read-only broker credentials (leave the password empty if the approved broker does not require one).
- `CAMPUSSAFE_SHUTTLE_FEED_SOURCE` - display label shown in the legend (for example `NimBus locator (USM routes A-E)`).

The NimBus adapter subscribes to `nimbus/locator/<locator-id>/<bus-id>`, reads `msg.pos.x` (longitude), `msg.pos.y` (latitude), optional `msg.pos.c` (heading), `msg.t` (Unix seconds), and `msg.r`. Locator route ids `119730`-`119734` map to routes `A`-`E`; placeholder bus ids starting with `4`, unknown routes, invalid coordinates, stale retained messages older than 5 minutes, and malformed payloads are ignored. Connection loss marks the layer **unavailable** while retaining recent positions so the browser can age them out.

An approved JSON feed URL can be used instead: set `CAMPUSSAFE_SHUTTLE_FEED_URL`, optional `CAMPUSSAFE_SHUTTLE_FEED_TOKEN`, and `CAMPUSSAFE_SHUTTLE_POLL_SECONDS` (default 20, clamped to 10-300). The gateway fetches it server-side. The JSON shape is (timestamps may be ISO strings, seconds, or milliseconds since the epoch):

```json
{"fetchedAt":1798431425000,"buses":[{"id":"bus-1","routeId":"A","lat":5.357,"lng":100.303,"heading":90,"fixAt":1798431400000}]}
```

Rapid Penang-style `fixes`/`busId` payloads are also accepted. With either feed, entries with invalid coordinates, unknown routes, or malformed timestamps are dropped. The browser treats positions under 60 seconds old as live, 60-300 seconds as ageing (dimmed with a dashed ring), and hides anything older than 5 minutes. `unconfigured` and `unavailable` states never fabricate positions or ETAs. Shuttle state is in-memory only, is not stored in SQLite or synced to Supabase, and is never mixed into SOS or incident data.

## Pi 5 anchor readings

Only run the anchor in an approved lab or with permission for the test location and period; scanning the live campus without consent is not part of this setup. `campussafe-anchor.service` runs [`campussafe/anchor.py`](campussafe/anchor.py) separately from the gateway. It uses `hcitool lescan --passive --duplicates` through BlueZ with line-buffered output, hashes each BLE address with a cryptographically random in-memory salt for deduplication, and emits **only aggregate counts** at UTC minute boundaries to `campussafe/metrics/zone_a`. The salt rotates every 15 minutes; the per-window digest set is cleared every minute. BLE scan lines, raw addresses, and digests are never sent to the gateway or logged. The anchor also reports health every 30 seconds to `campussafe/health/anchor_1`. Check `systemctl status campussafe-anchor` and `journalctl -u campussafe-anchor -n 30 --no-pager` on the Pi; the latter prints only counts and radio status. The Pi 5 unit sends SIGTERM only to the anchor process on restart so it can stop `hcitool` with SIGINT and disable the controller's scan cleanly. If an older install was stopped with SIGTERM and new scans fail with `Set scan parameters failed: Input/output error`, stop **only** the Pi 5 anchor, reset **its** `hci0` with `sudo hciconfig hci0 reset`, then start the anchor. Do not reset the Pi 4 Bluetooth radio while its Zone B anchor is scanning; stop that anchor first if needed.

**Wi-Fi monitoring has been removed from CampusSafe.** Both Pis keep their network uplinks unchanged and only the approved BLE anchors make radio observations. For backward compatibility, new anchor MQTT metrics still include `wifi_count: null` and `wifi_healthy: false`; historical metrics and dashboard-history objects retain their original fields. The BLE-only index ignores Wi-Fi fields, which are hidden in the UI. For each zone and MYT hour, the gateway takes the median of hourly BLE medians from three prior distinct days within the last seven days, requiring at least 30 healthy 60-second windows per day/hour. The current day is excluded. Until three days qualify, or if the learned baseline is zero, the index is unavailable rather than invented. Manual baselines are retained for legacy API compatibility but do not affect scoring.

## Pi 4 Zone B anchor

With permission for the test location, run `python backend/tools/deploy_pi4.py <pi4-tailnet-ip> <pi5-tailnet-ip>` from the workstation after installing `requirements-dev.txt`. This **first-install-only** tool verifies both models, refuses to overwrite existing CampusSafe anchor files, creates a one-year lab MQTT CA and a Pi 5 server certificate with its tailnet IP in the subject alternative name, and binds TLS MQTT port 8883 **only to `tailscale0`**. The Pi 4 pins the CA and verifies the server certificate, then authenticates as `anchor_2`, which is limited by the broker ACL to writing `campussafe/metrics/zone_b` and `campussafe/health/anchor_2`. The loopback broker, gateway credentials, and the Pi 4's other FullBus services are preserved, but `fullbus-sensor` must be stopped and disabled first because two scanners cannot share `hci0`; the tool refuses to install while it is active or enabled. No Supabase secret or gateway environment file is copied to the Pi 4. Renew the CA and certificate before they expire; the tool deliberately does not overwrite an existing installation.

On this Pi 4, `wlan0` remains its network uplink. `campussafe-anchor-2.service` runs its own passive BLE scan with `hcitool` over direct HCI and does not use the FullBus sensor, BlueZ discovery, or FullBus's MQTT payloads. It holds only 60-second in-memory salted digests and publishes aggregate BLE counts; scanned identifiers are never logged. If its scanner stops, the Zone B BLE reading becomes unhealthy rather than pretending to be zero. Check `systemctl status campussafe-anchor-2` and `journalctl -u campussafe-anchor-2 -n 30 --no-pager`. The unit uses `KillMode=mixed` so the anchor can stop `hcitool` with SIGINT on restart. Its root-only credentials are in `/etc/campussafe/anchor-2.env`; the Pi 5 signing key stays root-only in `/etc/mosquitto/campussafe-tls/`.

For a local API smoke test, install `requirements-dev.txt`, set `CAMPUSSAFE_DB_PATH` to a writable path and `CAMPUSSAFE_MQTT_HOST` to a broker you control, and run `uvicorn campussafe.app:app --host 127.0.0.1 --port 8000` from `backend/`. `/healthz` requires no credentials and reports **drill** mode. Set Supabase and operator configuration to exercise protected endpoints. Run tests with:

```sh
cd backend
python -m pip install -r requirements-dev.txt
python -m pytest -q
node --test tests/dashboard_map.test.cjs
```

Local Supabase settings load from `backend/.env` (git-ignored); copy `backend/.env.example` to `backend/.env` and fill values there instead of committing them. To verify the public connection read, run `python backend/tools/check_supabase.py` from the repo root. The service-role secret key (`SUPABASE_SECRET_KEY`) stays server-side only and is required for gateway uploads.

## Message contract

All MQTT messages use QoS 1, JSON, `schema_version: 1`, a fresh random UUIDv4 `event_id` (never derived from a device identifier), `node_id`, and a timezone-aware `timestamp`. Metric `window_start` is a UTC minute boundary. The ESP32 post sends to `campussafe/sos/post_01`:

```json
{"schema_version":1,"event_id":"bb7241ef-c449-4683-bacf-62b3bf081f5e","node_id":"post_01","timestamp":"2026-12-25T10:00:00Z","pir_motion":false}
```

An anchor publishes to its own `campussafe/metrics/<zone>` topic:

```json
{"schema_version":1,"event_id":"b94bb888-cce7-46d9-b6d0-78a05c7bfb61","node_id":"anchor_1","timestamp":"2026-12-25T10:01:00Z","zone_id":"zone_a","window_start":"2026-12-25T10:00:00Z","wifi_count":null,"ble_count":3,"wifi_healthy":false,"ble_healthy":true}
```

Every anchor sets `wifi_count` to `null` and `wifi_healthy` to `false` for compatibility. Never send MAC addresses, hashes, radio fingerprints, or raw scan frames in these messages. Health uses `campussafe/health/<node_id>` and the envelope plus `online: true`. The gateway sends `received` and `acknowledged` commands to `campussafe/command/post_01`; the ESP32 must show separate feedback for button press, server receipt, and operator acknowledgment.

For a phone drill:

```json
{"event_id":"590c154e-6fc7-4eac-90be-cfd71a6e56b8","drill_code":"<short-lived code>","test_id":"volunteer_1","zone_id":"zone_a"}
```

POST it to `/api/sos`; GPS `latitude`, `longitude`, and `accuracy_m` are optional and must be permission-granted by the tester. The HTTPS response confirms **Pi 5 receipt**, not a real emergency response. All other `/api` endpoints require an operator token. The older `POST /api/baselines/zone_a` remains available for existing clients but stored manual baselines are ignored by automatic scoring. Operators act on incidents with `POST /api/incidents/<id>/acknowledge`, `/dispatch`, and `/resolve`.

## Limitations and cleanup

- The Pi 4 Zone B anchor is a separate TLS-authenticated install. ESP32 call-post firmware reached the GCP TLS broker and delivered a Pi 5 health heartbeat and aggregate Zone C BLE metric; its physical SOS button, PIR, LED, receipt, and acknowledgment path are **not yet drill-verified**. Wi-Fi scanning is out of scope. The BLE index needs three comparable prior days of healthy windows and a positive learned baseline; it is not a headcount. The phone PWA and operator dashboard are bundled in `campussafe/web/`.
- The dashboard and phone PWA need the Pi's Supabase URL, publishable key, operator emails, and a short-lived drill code to be usable. `websockets` is now in `requirements.txt` so Uvicorn serves `/ws/dashboard` on both the workstation and the Pi venv.
- Tailscale Serve may require tailnet HTTPS approval before it can expose the API. A Tailscale peer being listed does not prove that SSH or the API is reachable; check both before field testing.
- The broker must enforce the supplied per-node ACLs: payload `node_id` validation alone does not authenticate a sender.
- Live cloud sync requires network access to Supabase; local incidents and dashboard snapshots continue during a cloud outage. If the Pi 5 itself fails, the system is offline.
- After assignment evaluation, remove drill rows in Supabase (`DELETE FROM public.gateway_records`) and delete the local SQLite database while the service is stopped. Keep only anonymized results.
