# CampusSafe Pi 5 gateway

This is the **drill-only backend** described in [`docs/IMPLEMENTATION.md`](../docs/IMPLEMENTATION.md). It accepts phone and call-post drill alerts, validates MQTT aggregate telemetry, maintains a local SQLite source of truth, streams a dashboard snapshot over WebSocket, and synchronizes records to Supabase. It does **not** scan radios, provide the PWA/dashboard UI, or contact USM security.

The Pi 5 gateway can be bootstrapped from a workstation using `python backend/tools/deploy_pi.py <pi5-tailscale-ip>` after installing `requirements-dev.txt`. That command reads `RASPBERRY_PASS` from the project-root **untracked** `.env`, verifies the Pi model, and refuses to overwrite an existing installation. It installs a **loopback-only** authenticated Mosquitto broker and gateway; it does not enable remote MQTT clients, Supabase, operator login, or phone drill codes without their separate configuration. `pi_probe.py <peer> [peer...]` provides read-only checks. `pi_expose.py <pi5-ip>` configures private Tailscale Serve only if no previous Serve configuration exists.

After bootstrap, `python backend/tools/pi_smoke.py <pi5-ip>` checks `/healthz` and authenticates to the local MQTT broker **without printing its password**. The bootstrap leaves drill codes and Supabase settings blank on purpose: operator endpoints are unavailable until configured. If Tailscale Serve is unavailable, do not open port 8000 to the public network; an SSH tunnel (`ssh -L 8000:127.0.0.1:8000 wanadam@<pi5-ip>`) gives a tester access to the local API when SSH is reachable.

## Before deployment

1. Obtain permission for the field scan and for uploading aggregate test data. Validate scanner radios separately. Never ingest raw MAC addresses.
2. Identify which Tailscale peer is the **Raspberry Pi 5**; do not assume the peer name determines its model.
3. Install Python 3.11+, Mosquitto, and Tailscale on the Pi. Set the machine clock to UTC/NTP.
4. Apply the repository migration in [`supabase/migrations`](../supabase/migrations/20261225160000_gateway_records.sql) to the intended Supabase project. A GitHub connection alone does not prove that migrations run automatically; verify the table exists before field use. Create named operator accounts in Supabase Auth and list their email addresses in `CAMPUSSAFE_OPERATOR_EMAILS`.
5. Install Mosquitto with per-node credentials, TLS for remote devices, and topic ACLs. [`deploy/mosquitto.conf.example`](deploy/mosquitto.conf.example) and [`deploy/mosquitto.acl.example`](deploy/mosquitto.acl.example) are templates, **not ready-to-use certificates or passwords**. The automatic Pi 5 bootstrap configures **only loopback port 1883**; provision a trusted CA and a server certificate with a hostname/IP the Pi 4 and ESP32 can verify before enabling remote port 8883. Do not expose remote MQTT beyond the approved test network or tailnet.

## Install on the Pi 5

Copy this repository to `/opt/campussafe`. With a dedicated `campussafe` user that owns `/var/lib/campussafe`, run:

```sh
python3 -m venv /opt/campussafe/.venv
/opt/campussafe/.venv/bin/python -m pip install -r /opt/campussafe/backend/requirements.txt
```

Copy [`backend/.env.example`](.env.example) to `/etc/campussafe/gateway.env`, set real values, and restrict it to the service user (`chmod 600`). Set a **short-lived drill code and expiry**; never commit the filled file. Use the local Mosquitto gateway account, Supabase project URL, publishable/anon key, and service-role key. Install [`deploy/campussafe.service`](deploy/campussafe.service) as a systemd unit, then enable it:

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

Use its tailnet HTTPS name for phone/browser tests. Do **not** use Tailscale Funnel: it exposes the prototype publicly. Operator endpoints require a Supabase access token in `Authorization: Bearer <token>`. The browser WebSocket sends `{"type":"auth","access_token":"<token>"}` immediately after connecting; it receives `{"type":"dashboard","data":...}` snapshots thereafter. Existing verified operator tokens are cached for up to five minutes during a cloud outage; new operator sign-ins require Supabase. Set the Supabase values and an allowed operator email in `/etc/campussafe/gateway.env` on the Pi, then restart `campussafe`; never copy the service-role key into browser or device code.

For a local API smoke test, install `requirements-dev.txt`, set `CAMPUSSAFE_DB_PATH` to a writable path and `CAMPUSSAFE_MQTT_HOST` to a broker you control, and run `uvicorn campussafe.app:app --host 127.0.0.1 --port 8000` from `backend/`. `/healthz` requires no credentials and reports **drill** mode. Set Supabase and operator configuration to exercise protected endpoints. Run tests with:

```sh
cd backend
python -m pip install -r requirements-dev.txt
python -m pytest -q
```

## Message contract

All MQTT messages use QoS 1, JSON, `schema_version: 1`, a fresh random UUIDv4 `event_id` (never derived from a device identifier), `node_id`, and a timezone-aware `timestamp`. Metric `window_start` is a UTC minute boundary. The ESP32 post sends to `campussafe/sos/post_01`:

```json
{"schema_version":1,"event_id":"bb7241ef-c449-4683-bacf-62b3bf081f5e","node_id":"post_01","timestamp":"2026-12-25T10:00:00Z","pir_motion":false}
```

An anchor publishes to its own `campussafe/metrics/<zone>` topic:

```json
{"schema_version":1,"event_id":"b94bb888-cce7-46d9-b6d0-78a05c7bfb61","node_id":"anchor_1","timestamp":"2026-12-25T10:01:00Z","zone_id":"zone_a","window_start":"2026-12-25T10:00:00Z","wifi_count":5,"ble_count":3,"wifi_healthy":true,"ble_healthy":true}
```

A BLE-only Zone C message sets `wifi_count` to `null` and `wifi_healthy` to `false`. Never send MAC addresses, hashes, radio fingerprints, or raw scan frames in these messages. Health uses `campussafe/health/<node_id>` and the envelope plus `online: true`. The gateway sends `received` and `acknowledged` commands to `campussafe/command/post_01`; the ESP32 must show separate feedback for button press, server receipt, and operator acknowledgment.

For a phone drill:

```json
{"event_id":"590c154e-6fc7-4eac-90be-cfd71a6e56b8","drill_code":"<short-lived code>","test_id":"volunteer_1","zone_id":"zone_a"}
```

POST it to `/api/sos`; GPS `latitude`, `longitude`, and `accuracy_m` are optional and must be permission-granted by the tester. The HTTPS response confirms **Pi 5 receipt**, not a real emergency response. All other `/api` endpoints require an operator token. The operator can set `POST /api/baselines/zone_a` with `{"wifi":20,"ble":10}` after calibration and act on incidents with `POST /api/incidents/<id>/acknowledge`, `/dispatch`, and `/resolve`.

## Limitations and cleanup

- Remote broker-to-node delivery and hardware scanning are **not verified** by the gateway installation. Radio-scanning firmware/Pi scanner, PWA, and dashboard UI are not in this backend package.
- Tailscale Serve may require tailnet HTTPS approval before it can expose the API. A Tailscale peer being listed does not prove that SSH or the API is reachable; check both before field testing.
- The broker must enforce the supplied per-node ACLs: payload `node_id` validation alone does not authenticate a sender.
- Live cloud sync requires network access to Supabase; local incidents and dashboard snapshots continue during a cloud outage. If the Pi 5 itself fails, the system is offline.
- After assignment evaluation, remove drill rows in Supabase (`DELETE FROM public.gateway_records`) and delete the local SQLite database while the service is stopped. Keep only anonymized results.
