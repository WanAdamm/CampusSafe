# Zone C ESP32-S3 drill call post

**DRILL — not monitored for emergencies.** This is a practice SOS, not an emergency channel. Put this exact label beside the physical SOS button. The Pi 5 confirms receipt, not dispatch by USM security.

This source targets ESP-IDF **5.3**, the [Cytron Maker Feather AIoT S3](https://my.cytron.io/p-maker-feather-aiot-s3), and the existing CampusSafe MQTT v1 contract. The firmware is built with ESP-IDF 5.3.5 and flashed to the board; the Pi 5 received a real health heartbeat and a healthy Zone C BLE metric. The SOS button, PIR, LED and receipt/acknowledgment behaviour still require a physical drill. The [board's pin definitions](https://github.com/espressif/arduino-esp32/blob/3.3.8/variants/cytron_maker_feather_aiot_s3/pins_arduino.h) map **A4 and D4 to the same GPIO4**; A3 is GPIO5, A2 is GPIO6, and VP_EN is GPIO11.

**Wiring update reported by the user:** the SOS button lead has been moved from **A4 to A3 (GPIO5)**; its other lead remains on the negative rail. The PIR stays on the left Maker Port **D4 (GPIO4)**. This separates the inputs. A4 and D4 are the same GPIO, so **do not power the board if the button is still connected to A4**. The updated wiring has not been independently tested.

| Part | Board pin | Wiring / role **after the button move** |
| --- | --- | --- |
| SOS button | **A3 / GPIO5** | User reports the lead has moved from A4 to A3; other lead stays on negative rail. Normally open to GND; internal pull-up, active low. |
| Test button (optional) | D8 / GPIO8 | Normally open to GND; LED self-test only, never publishes SOS. Leave open if unused. |
| PIR signal | Left Maker Port **D4 / GPIO4** | Keep SIG on D4. PIR is context only, never gates the button. **3.3 V logic maximum.** |
| PIR power | Left Maker Port **VP / G** | Keep VCC on VP and GND on G. On this board VP is a switched **3.3 V** rail; firmware turns it on using GPIO11. You confirmed this PIR module works from VP in a previous lab test. SIG must remain within 3.3 V GPIO limits. |
| Status LED | **A2 / GPIO6** | Keep anode on A2; cathode → resistor → negative rail. Verify resistor is 220–470 Ω and rail shares board GND. |
| Buzzer (optional, **not implemented**) | D7 / GPIO7 | Reserve pin only. Do not connect a high-current buzzer directly to GPIO. |

Before applying power, check continuity from the PIR's D4 signal to A4 and verify they are the same net; then confirm the SOS button is on **A3**, not A4. Avoid ESP32-S3 strapping, USB, and flash pins. `USB Serial Device (COM9)` identifies a USB serial interface but does not prove which firmware or wiring is installed.

## Before provisioning (local-LAN alternative)

1. Obtain permission for this drill, test location and time. The call post passively scans BLE and sends only 60-second aggregate counts, never scanned device identifiers. Label the SOS button with the drill warning above.
2. Arrange a private Wi-Fi network reachable by both the ESP32 and Pi 5. The existing Pi 5 remote MQTT listener on port 8883 binds **only to `tailscale0`**; an ordinary ESP32 Wi-Fi client cannot reach it. Do **not** point the ESP32 at `100.78.102.3`, expose port 1883, open the broker to the public internet, or modify the Pi 4's remaining FullBus services.
3. On the Pi 5, add a **separate TLS-only listener on a fixed private LAN IP**, e.g. port 8884 bound only to that IP, with firewall access only from the approved test LAN. Keep the Pi 4's tailnet-only port 8883 and the loopback-only port 1883 unchanged. Have the Pi 5's existing CampusSafe CA sign a new server certificate whose SAN contains the exact LAN IP (or trusted DNS hostname) configured in the firmware; verify the certificate, key permissions, broker config, and listener before restarting Mosquitto. The repository's `backend/deploy/mosquitto.conf.example` listens on `0.0.0.0` and **must not** be installed as-is.
4. Confirm the live `/etc/mosquitto/campussafe.acl` grants `post_01` write access **only** to `campussafe/sos/post_01`, `campussafe/health/post_01`, and `campussafe/metrics/zone_c`, and read access **only** to `campussafe/command/post_01`. Provision a **new random `post_01` password** using `sudo mosquitto_passwd /etc/mosquitto/campussafe.passwd post_01` (interactive; never put it on a shell command line). Check existing accounts remain valid.
5. Ensure the ESP32 can synchronize UTC time over the private network (an approved NTP server, or a private NTP service). Without trusted time it holds a button event locally and displays *delivery unconfirmed*, rather than inventing a timestamp. TLS validation may also require a correct clock. If time was unknown at the press, the `timestamp` field is the first-send time, **not** a claimed press time; the Pi records its own receipt time.

### First: hotspot reachability probe

`probe/` is a separate ESP-IDF application that **does not send SOS or use MQTT credentials**. It joins the configured hotspot and tries TCP port 22 on the Pi 5's *hotspot LAN address* (SSH already listens there); a `PASS` confirms peer-to-peer reachability only, **not** TLS/MQTT. The Pi 5's Wi-Fi IP was observed as `10.111.215.29/24` during preparation, but hotspot DHCP can change it. Confirm the current address with `ip -4 addr show wlan0` on the Pi 5, and use the actual address rather than its Tailscale IP.

Install ESP-IDF 5.3, copy `main/campussafe_secrets.h.example` to git-ignored `main/campussafe_secrets.h`, and fill **only** `CAMPUSSAFE_WIFI_SSID`, `CAMPUSSAFE_WIFI_PASSWORD`, and `CAMPUSSAFE_MQTT_HOST` with the private hotspot and the Pi 5's current LAN IP. The other placeholder fields are unused by the probe. In an ESP-IDF terminal:

```text
cd firmware/call_post/probe
idf.py set-target esp32s3
idf.py build
idf.py -p COM9 flash monitor
```

The workstation has ESP-IDF 5.3.5 installed at `C:\esp-idf-5.3`; credentials are in the ignored private header, not this repository. Do not post the hotspot password in a chat or commit the filled header. Flashing replaces the board's running application but does not erase its NVS; first confirm that no earlier call-post firmware has an unconfirmed drill SOS. If the probe shows Wi-Fi connected but TCP/22 fails, check the hotspot's client-isolation setting and Pi 5 firewall before touching Mosquitto.

**Bench result (December 25, 2026):** A temporary Arduino reachability-only probe (not the ESP-IDF call-post application) was compiled and flashed to the Cytron board using installed Arduino tooling. The ESP32 and Pi 5 joined the same POCO X7 Pro hotspot on `10.111.215.0/24`; ESP32 → Pi 5 TCP/22 failed, and the Pi 5 could not resolve the ESP32 as a LAN neighbor. SSH was listening on the Pi 5 LAN interface. This is consistent with hotspot client isolation; do not provision a Pi LAN MQTT listener on that hotspot. The observed DHCP addresses are temporary, not permanent broker settings.

**GCP relay (December 25, 2026):** The ESP32 reached the separate TLS-only CampusSafe broker on the `cpc357-lab-vm` GCP VM over the hotspot. Its public IP `136.115.20.248` was reserved. The VM's original lab MQTT/API services were left alone; the Pi 5 local broker bridges `campussafe/sos/post_01`, `campussafe/health/post_01`, and `campussafe/metrics/zone_c` inbound, and `campussafe/command/post_01` outbound. The ignored local `main/campussafe_secrets.h` has been provisioned with the VM's public CA and the `post_01` credential. The ESP-IDF call-post firmware with BLE scanning was built and flashed; the Pi 5 received a healthy Zone C metric for the 15:20 UTC minute with `ble_count: 43`. **No physical SOS drill has been performed.** Do not treat a broker QoS 1 response as a Pi receipt: only a matching `received` command from the gateway confirms receipt. Internet loss delays Zone C delivery, even while the Pi dashboard remains available on the tailnet.

For step 3, this is the *shape* of a separate Mosquitto drop-in after you have an approved fixed Pi 5 LAN IP and a correctly signed certificate. It is **not** a ready-to-install configuration; replace the documentation-only IP and paths, and check the live Mosquitto configuration's global authentication/ACL settings:

```conf
# /etc/mosquitto/conf.d/campussafe-post-lan.conf
listener 8884 192.0.2.1
certfile /etc/mosquitto/campussafe-tls/post-lan.crt
keyfile /etc/mosquitto/campussafe-tls/post-lan.key
tls_version tlsv1.2
```

The existing CA private key stays on the Pi 5. Before changing the live broker, check that `openssl x509 -in post-lan.crt -noout -ext subjectAltName` contains `IP Address:<approved LAN IP>`, `openssl verify -CAfile ca.crt post-lan.crt` succeeds, the broker account is topic-limited, and the listener binds only to that interface. Keep backups of the existing broker configuration and password file for a rollback. Do not restart the broker until you can check both the Pi 5 gateway and Pi 4 Zone B anchor immediately afterwards.

## Build, provision and flash (your side)

Install Espressif's ESP-IDF **5.3** for ESP32-S3, with its `idf.py` tool and drivers. From an ESP-IDF terminal:

```text
cd firmware/call_post
idf.py set-target esp32s3
idf.py build
idf.py -p COM9 flash monitor
```

The git-ignored `main/campussafe_secrets.h` is already provisioned locally with the hotspot Wi-Fi, VM address, topic-restricted `post_01` password, and **public CA certificate PEM**. **Do not overwrite it with the `.example` file.** Confirm ESP32 time sync using the configured NTP host before expecting TLS or SOS delivery. On Linux/macOS use the actual serial port rather than `COM10`; it can change after every flash. Never put a CA private key, Supabase token, or a real person's ID in the firmware. The password is embedded in firmware: secure the workstation and binary; rotate it if the board is lost.

Before power or flashing, verify the reported button move: button to **A3**, PIR signal to **D4**, and no button lead on A4. The PIR's VP operation was confirmed in your lab test. The board has 8 MB flash; `partitions.csv` enlarges the factory app partition while keeping NVS at `0x9000` (24 KB). Do not `erase-flash` on a provisioned board without first deciding how to preserve an unsent drill SOS: NVS stores one pending event UUID and its timestamp so reboot/reconnect retries the **same** event. It never stores observed radio identifiers. A second button press while an SOS is pending does not create a second incident.

## Behaviour and verification

The LED shows a short fast blink on press, a slow flash while delivery is **unconfirmed**, steady on after the Pi 5 sends `received`, and a double flash after an operator sends `acknowledged`. Print this pattern legend beside the physical button so testers can distinguish the states. Holding the test button makes the LED flash quickly but never sends SOS. The LED is never evidence that emergency responders were contacted. PIR motion is recorded at button-press time, never used to block a button.

The firmware publishes `schema_version: 1`, a fresh UUIDv4 event ID, `node_id: post_01`, UTC timestamp and `pir_motion` on `campussafe/sos/post_01` with MQTT QoS 1. The PIR state is sampled at the button press and kept with the pending event across retries. It publishes a health heartbeat every 30 seconds when connected and time-synced. Passive BLE scanning publishes a count of distinct observed BLE addresses per completed UTC minute on `campussafe/metrics/zone_c` (QoS 1). A fresh random salt per minute protects temporary in-RAM digests; no scanned addresses or digests are logged, persisted or transmitted. The count is an approximate radio observation, **not a count of people**. The first partial minute and unhealthy/overflowed windows are skipped; offline windows are not replayed. It subscribes to the existing command topic and accepts only matching incident IDs and `received`/`acknowledged` states. Commands are not retained; after a reconnect an unsent event is retried until a `received` command arrives.

**Limit:** if the post is offline when the operator acknowledges an already-received drill, the non-retained acknowledgment may be missed. The LED then remains at *received*; the operator dashboard is authoritative. Do not interpret that LED as proof that nobody acknowledged, or as a real emergency status.

With an authorised operator watching the dashboard:

1. Test the LED button and PIR electrical levels locally; **do not** use a real emergency as a test.
2. Press SOS with PIR inactive: confirm exactly one **Zone C drill** incident appears, LED changes to steady after Pi receipt, and PIR is shown false. Then have the operator acknowledge it and check the LED double flash.
3. Press again with PIR active and verify the PIR field changes, but neither PIR state prevents SOS.
4. Disconnect Wi-Fi or the broker, press once, confirm the slow **unconfirmed** flash, restore connectivity and time, and verify **one** incident with the same event ID across retries/reboot. Do not delete NVS just to make this test pass.
5. Verify a wrong MQTT identity cannot publish and the ESP32 cannot write other topics; verify the existing Pi 5 gateway, Zone A/B anchors and Pi 4's remaining FullBus services remain active.

To verify Zone C BLE, keep the hotspot on for two full minutes, then check the Pi 5 for a new `zone_c` metric with `ble_healthy: true` and its `ble_count`; the dashboard should show the same value. The scanner runs separately from the SOS state and the telemetry uses a non-blocking MQTT queue. No map marker is pinned for this call post until its physical position is surveyed.
