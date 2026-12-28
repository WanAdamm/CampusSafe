# CampusSafe

**DRILL — not monitored for emergencies.** CampusSafe is a university-assignment prototype for infrastructure-only IoT safety and radio-activity monitoring. It demonstrates a three-zone drill SOS and activity system using real BLE sensor readings; nothing is routed to USM security or any real emergency service.

## What it does

- **Drill SOS from a phone or fixed call post** — a short-lived drill code lets a phone tester submit a drill over HTTPS; an ESP32-S3 call post sends button/press events over authenticated MQTT. PIR motion is supporting context and never blocks a button press.
- **Live operator dashboard** — Supabase-authenticated operators see node health, zone activity readings, a locally bundled USM Main Campus map, and an incident queue that steps through acknowledge → dispatch → resolve.
- **Optional shuttle overlay** - a separate map layer labels approved-feed shuttle positions with their route letter (`A`-`E`, `T310`) and hides stale positions; it is off unless an approved NimBus MQTT or JSON feed is configured and never feeds SOS/incident logic.
- **Infrastructure-only activity index** — Pi 5 (Zone A), Pi 4 (Zone B), and ESP32-S3 (Zone C) anchors count distinct BLE observations per 60-second window and publish **aggregate counts only**. Scanned identifiers and temporary salted digests never leave the anchor's memory.
- **Resilient local gateway** — FastAPI on the Pi 5 validates and deduplicates messages, stores incidents and telemetry in SQLite, streams updates over WebSocket, and syncs permitted records to Supabase when internet is available.
- **Offline-friendly web app** — the operator dashboard (`/`) and phone drill PWA (`/sos`) are served by the same FastAPI process with self-hosted fonts, icons, scripts, and map data, so no CDN is required on the tailnet.

CampusSafe is **not** a production emergency service, a pedestrian counter, or a precise location tracker. See [Limitations](#limitations).

## Architecture

```text
Phone PWA (/sos) ──HTTPS──┐
                          ▼
Pi 5 gateway  ──── FastAPI + SQLite + WebSocket ──── Operator dashboard (/)
  │  ▲                  │
  │  └─ Mosquitto MQTT  └──── synced records ────► Supabase (Auth + storage)
  │
  ├── Zone A: Pi 5 BLE anchor (local scan, aggregate counts)
  ├── Zone B: Pi 4 BLE observer (shares existing BlueZ discovery, TLS MQTT)
  └── Zone C: ESP32-S3 call post (button, PIR, LED, passive BLE scan)
                └── through TLS MQTT relay (GCP VM) when on an isolated network
```

Zone activity uses an experimental BLE activity index: the current BLE count is compared against a per-zone, per-hour baseline learned from three prior qualifying days. Missing or unhealthy data is shown as unavailable rather than zero, and the index is **not** a headcount. An experimental isolation warning appears only after a valid index stays below 50 for 15 consecutive minutes. Wi-Fi scanning has been removed from scope.

## Repository layout

| Path | Contents |
| --- | --- |
| `backend/campussafe/` | FastAPI app, MQTT handling, storage, anchors, and the bundled web app |
| `backend/campussafe/web/` | Operator dashboard, phone drill PWA, service worker, icons, and bundled USM Main Campus map |
| `backend/tools/` | Pi 5 / Pi 4 deployment, smoke checks, and Supabase connectivity helpers |
| `backend/deploy/` | Example systemd units, Mosquitto config/ACLs, and TLS relay provisioning |
| `backend/tests/` | Backend `pytest` suite and dashboard `node --test` suite |
| `firmware/call_post/` | ESP-IDF 5.3 firmware for the Zone C ESP32-S3 call post, plus a reachability probe |
| `supabase/migrations/` | SQL migrations for Supabase tables |
| `docs/` | Implementation plan, test report, and proposal PDF |

Full component and deployment details are in [`backend/README.md`](backend/README.md) and [`firmware/call_post/README.md`](firmware/call_post/README.md).

## Getting started (local workstation)

Prerequisites: Python 3.11+, Node.js (for dashboard tests), and a reachable MQTT broker if you want live telemetry. The gateway can start without Supabase, but operator endpoints and sign-in stay unavailable until it is configured.

```sh
cd backend
python -m venv .venv
# Windows PowerShell: .\.venv\Scripts\Activate.ps1
# Linux/macOS: source .venv/bin/activate
python -m pip install -r requirements-dev.txt
copy .env.example .env   # fill values; .env is git-ignored
uvicorn campussafe.app:app --host 127.0.0.1 --port 8000
```

Then open `http://127.0.0.1:8000/` for the dashboard and `http://127.0.0.1:8000/sos` for the phone drill page. `GET /healthz` reports `{"status":"running","mode":"drill"}`.

Configuration is loaded from environment variables, with `backend/.env` used for local runs. Key settings are listed in [`backend/.env.example`](backend/.env.example): MQTT broker credentials, a short-lived drill code and expiry, allowed operator emails, and Supabase URL/keys. Never commit a filled `.env` or put the Supabase secret key in browser or device code.

## Deploying to the hardware

See [`backend/README.md`](backend/README.md) for the full deployment guide, including:

- `backend/tools/deploy_pi.py <pi5-tailscale-ip>` — bootstraps the Pi 5 gateway, Mosquitto broker, and Zone A anchor; `--update` replaces the app safely with backup/rollback.
- `backend/tools/deploy_pi4.py <pi4-tailnet-ip> <pi5-tailnet-ip>` — first-install-only setup for the Zone B anchor over TLS on `tailscale0`.
- `backend/tools/pi_smoke.py` and `pi_probe.py` — read-only health and connectivity checks.
- [`firmware/call_post/README.md`](firmware/call_post/README.md) — wiring, provisioning, flashing, and verification steps for the ESP32-S3 call post.

Before any field test, obtain permission for the scanning location, test period, and data upload; label every SOS surface as a drill; and never ingest or transmit raw MAC addresses.

## Running tests

```sh
cd backend
python -m pytest -q
node --test tests/dashboard_map.test.cjs
```

The latest results and deployment checks are recorded in [`docs/TESTING.md`](docs/TESTING.md). Automated tests cover the gateway, MQTT processing, storage, authentication, baseline learning, anchors, and firmware wiring. Physical call-post button/PIR/LED behavior, live operator sign-in, phone GPS flow, and end-to-end outage/resync still require supervised field verification.

## Documentation

- [`docs/IMPLEMENTATION.md`](docs/IMPLEMENTATION.md) — scope, architecture, MQTT contract, heatmap methodology, privacy, and build sequence
- [`docs/TESTING.md`](docs/TESTING.md) — test report, integration checks, and remaining verification items
- [`backend/README.md`](backend/README.md) — gateway, API routes, message contract, anchors, and Pi deployment
- [`firmware/call_post/README.md`](firmware/call_post/README.md) — ESP32-S3 call-post wiring, build, and verification
- [`docs/CampusSafe_ Infrastructure-Only IoT Safety & Heatmap System Proposal.pdf`](docs/CampusSafe_%20Infrastructure-Only%20IoT%20Safety%20%26%20Heatmap%20System%20Proposal.pdf) — original project proposal

## Limitations

- The Pi 5 gateway is a single point of failure for the local prototype. An unsent call-post SOS is retried from NVS, but delivery is unconfirmed until the Pi acknowledges it.
- The activity index is experimental and depends on BLE advertising, randomization, scan conditions, and radio coverage. It is not a count of people.
- Zone A–C boundaries and the call-post position have not been surveyed, so zone activity is not overlaid as a geographic heatmap.
- Phone GPS is tester-reported and not independently verified; reports without in-campus GPS or a chosen zone are shown as location unknown.
- Live shuttle tracking requires an approved feed: the NimBus locator MQTT stream configured via `CAMPUSSAFE_SHUTTLE_NIMBUS_*`, or a JSON feed via `CAMPUSSAFE_SHUTTLE_FEED_URL`. Without one the Shuttles legend states that no feed is configured and shows no buses. Route geometry is attributed to USM Bus Tracker (`bus.usmcs.net`) and is not an official USM or Rapid Penang service. Feed positions are not verified by CampusSafe and are separate from SOS/incident data.
- Cloud sync and Zone C telemetry through the external relay require internet access. Supabase stores aggregate records, not scanned identifiers.
- This prototype is for supervised drills only. Delete drill records from local SQLite and Supabase after evaluation and retain only anonymized findings.
