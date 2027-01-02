"""Install the Zone B drill anchor with its own native HCI BLE scan.

The Pi 5 gains a tailnet-only TLS MQTT listener and an anchor_2-only broker
account. The Pi 4 scans directly with hcitool, so fullbus-sensor must be
stopped and disabled first; other FullBus services are left untouched.
Neither machine stores scanned device identifiers in CampusSafe.
"""

import argparse
import ipaddress
import secrets

from deploy_pi import (
    BACKEND, Stage, ensure_broker_user, install_tailscale_broker_dropin,
    mosquitto_user_exists, run,
)
from pi_probe import connect

PI5_TLS = "/etc/mosquitto/campussafe-tls"
PI5_LISTENER = "/etc/mosquitto/conf.d/zz-campussafe-remote.conf"
PI5_PASSWD = "/etc/mosquitto/campussafe.passwd"
PI5_DROPIN = "/etc/systemd/system/mosquitto.service.d/campussafe-tailscale.conf"
PI4_HOME = "/opt/campussafe-anchor"
PI4_ENV = "/etc/campussafe/anchor-2.env"
PI4_CA = "/etc/campussafe/anchor-2-ca.crt"
PI4_SERVICE = "/etc/systemd/system/campussafe-anchor-2.service"
SERVICE = "campussafe-anchor-2"


def absent(client, path: str) -> bool:
    return run(
        client,
        f"sh -c 'if test -e {path} || test -L {path}; "
        "then echo present; else echo absent; fi'",
        sudo=True,
    ) == "absent"


def preflight(pi4, pi5, pi5_ip: str):
    if "Raspberry Pi 4" not in run(pi4, "tr -d '\\000' </proc/device-tree/model"):
        raise RuntimeError("Zone B target is not a Raspberry Pi 4")
    if "Raspberry Pi 5" not in run(pi5, "tr -d '\\000' </proc/device-tree/model"):
        raise RuntimeError("Broker target is not a Raspberry Pi 5")
    ipaddress.IPv4Address(pi5_ip)
    if run(pi5, "tailscale ip -4") != pi5_ip:
        raise RuntimeError("Broker address must be its current Tailscale IPv4 address")
    if run(pi5, "systemctl is-active mosquitto campussafe").splitlines() != [
        "active", "active"
    ]:
        raise RuntimeError("Pi 5 broker and gateway must be active")
    if not all(absent(pi5, path) for path in (PI5_TLS, PI5_LISTENER, PI5_DROPIN)):
        raise RuntimeError("Pi 5 TLS listener already exists; refusing to overwrite it")
    if mosquitto_user_exists(pi5, "anchor_2"):
        raise RuntimeError("Pi 5 anchor_2 credential already exists; refusing to replace it")
    acl = run(
        pi5,
        "sh -c 'grep -q \"^user anchor_2$\" /etc/mosquitto/campussafe.acl "
        "&& grep -q \"^topic write campussafe/metrics/zone_b$\" "
        "/etc/mosquitto/campussafe.acl "
        "&& grep -q \"^topic write campussafe/health/anchor_2$\" "
        "/etc/mosquitto/campussafe.acl && echo ready || echo missing'",
        sudo=True,
    )
    if acl != "ready":
        raise RuntimeError("Pi 5 Zone B MQTT ACL is missing")
    if not all(absent(pi4, path) for path in (PI4_HOME, PI4_ENV, PI4_CA, PI4_SERVICE)):
        raise RuntimeError("Pi 4 CampusSafe anchor files already exist; refusing to overwrite")
    if run(pi4, f"systemctl is-active {SERVICE} 2>/dev/null || true") == "active":
        raise RuntimeError("Pi 4 CampusSafe anchor is already running")
    if (
        run(pi4, "systemctl is-active fullbus-sensor 2>/dev/null || true") == "active"
        or run(pi4, "systemctl is-enabled fullbus-sensor 2>/dev/null || true") == "enabled"
    ):
        raise RuntimeError(
            "Pi 4 fullbus-sensor is active or enabled; stop and disable it "
            "before installing the native BLE scanner"
        )
    try:
        ipaddress.IPv4Address(run(pi4, "tailscale ip -4"))
    except ValueError:
        raise RuntimeError("Pi 4 must be connected to Tailscale")
    run(pi4, "python3 -c 'import dbus; import gi; from gi.repository import GLib'")


def create_tls(pi5, stage: Stage, pi5_ip: str):
    ext = stage.add_text("server.ext", "\n".join((
        "basicConstraints=critical,CA:FALSE",
        "keyUsage=critical,digitalSignature,keyEncipherment",
        "extendedKeyUsage=serverAuth",
        f"subjectAltName=IP:{pi5_ip}",
        "",
    )))
    run(pi5, f"install -d -o root -g mosquitto -m 750 {PI5_TLS}", sudo=True)
    run(pi5, "openssl req -x509 -newkey rsa:2048 -sha256 -nodes -days 365 "
        f"-keyout {PI5_TLS}/ca.key -out {PI5_TLS}/ca.crt "
        "-subj '/CN=CampusSafe drill MQTT CA' "
        "-addext 'basicConstraints=critical,CA:TRUE' "
        "-addext 'keyUsage=critical,keyCertSign,cRLSign'", sudo=True, timeout=60)
    run(pi5, "openssl req -new -newkey rsa:2048 -sha256 -nodes "
        f"-keyout {PI5_TLS}/server.key -out {PI5_TLS}/server.csr "
        f"-subj '/CN={pi5_ip}'", sudo=True, timeout=60)
    run(pi5, f"openssl x509 -req -in {PI5_TLS}/server.csr "
        f"-CA {PI5_TLS}/ca.crt -CAkey {PI5_TLS}/ca.key "
        f"-CAcreateserial -out {PI5_TLS}/server.crt -days 365 -sha256 "
        f"-extfile {ext}", sudo=True, timeout=60)
    run(pi5, "sh -c '"
        f"chown root:mosquitto {PI5_TLS}/server.key {PI5_TLS}/server.crt "
        f"{PI5_TLS}/ca.crt && chmod 640 {PI5_TLS}/server.key "
        f"&& chmod 600 {PI5_TLS}/ca.key && "
        f"openssl verify -CAfile {PI5_TLS}/ca.crt {PI5_TLS}/server.crt"
        "'", sudo=True)
    listener = stage.add_text("remote.conf", "\n".join((
        "# Tailnet address only. Never expose unauthenticated or cleartext MQTT.",
        "# Reuses password_file, acl_file and allow_anonymous=false from campussafe.conf.",
        "# Bind the IPv4 tailnet address explicitly: bind_interface can select the",
        "# interface's IPv6 link-local address and leave the IPv4 tailnet refused.",
        f"listener 8883 {pi5_ip}",
        f"certfile {PI5_TLS}/server.crt",
        f"keyfile {PI5_TLS}/server.key",
        "tls_version tlsv1.2",
        "",
    )), mode=0o644)
    run(pi5, f"install -o root -g root -m 644 {listener} {PI5_LISTENER}", sudo=True)
    install_tailscale_broker_dropin(pi5, stage, pi5_ip)
    run(pi5, "systemctl daemon-reload", sudo=True)


def install_pi4(pi4, stage: Stage, ca_cert: str, mqtt_password: str, pi5_ip: str):
    local = BACKEND
    files = {
        name: stage.add_file(local / "campussafe" / name, f"campussafe/{name}")
        for name in ("__init__.py", "anchor.py", "models.py")
    }
    requirements = stage.add_file(local / "requirements-anchor.txt", "requirements.txt")
    unit = stage.add_file(local / "deploy" / "campussafe-anchor-2.service", "unit")
    ca = stage.add_text("ca.crt", ca_cert)
    env = stage.add_text("anchor-2.env", "\n".join((
        "ANCHOR_NODE_ID=anchor_2",
        "ANCHOR_ZONE_ID=zone_b",
        f"ANCHOR_MQTT_HOST={pi5_ip}",
        "ANCHOR_MQTT_PORT=8883",
        "ANCHOR_MQTT_USERNAME=anchor_2",
        f"ANCHOR_MQTT_PASSWORD={mqtt_password}",
        f"ANCHOR_MQTT_CA_FILE={PI4_CA}",
        "ANCHOR_BLE_SOURCE=hci",
        "ANCHOR_BLE_HCI=hci0",
        "ANCHOR_HEALTH_SECONDS=30",
        "",
    )))
    run(pi4, f"install -d -o root -g root -m 755 {PI4_HOME}/campussafe",
        sudo=True)
    for name, source in files.items():
        run(pi4, f"install -o root -g root -m 644 {source} "
            f"{PI4_HOME}/campussafe/{name}", sudo=True)
    run(pi4, f"python3 -m venv --system-site-packages {PI4_HOME}/.venv",
        sudo=True, timeout=90)
    run(pi4, f"{PI4_HOME}/.venv/bin/python -m pip install -q --no-input "
        f"-r {requirements}", sudo=True, timeout=600)
    run(pi4, f"sh -c 'cd {PI4_HOME} && "
        f"{PI4_HOME}/.venv/bin/python -c "
        "\"import paho.mqtt.client, pydantic; "
        "from campussafe.anchor import BleScanner\"'", sudo=True)
    run(pi4, "install -d -o root -g root -m 700 /etc/campussafe", sudo=True)
    run(pi4, f"install -o root -g root -m 644 {ca} {PI4_CA}", sudo=True)
    run(pi4, f"install -o root -g root -m 600 {env} {PI4_ENV}", sudo=True)
    run(pi4, f"install -o root -g root -m 644 {unit} {PI4_SERVICE}", sudo=True)
    run(pi4, "systemctl daemon-reload", sudo=True)
    run(pi4, f"systemctl enable --now {SERVICE}", sudo=True)
    if run(pi4, f"systemctl is-active {SERVICE}") != "active":
        raise RuntimeError("Pi 4 anchor did not become active")


def verify_connection(pi4, stage: Stage):
    verifier = stage.add_text("verify.py", """
import os
import socket
import ssl
from pathlib import Path
from threading import Event
import paho.mqtt.client as mqtt

env = dict(line.split("=", 1) for line in
           Path("/etc/campussafe/anchor-2.env").read_text().splitlines() if "=" in line)
host = env["ANCHOR_MQTT_HOST"]
ca = env["ANCHOR_MQTT_CA_FILE"]
context = ssl.create_default_context(cafile=ca)
with socket.create_connection((host, 8883), timeout=8) as sock:
    with context.wrap_socket(sock, server_hostname=host):
        pass
print("MQTT server TLS certificate verified")
accepted = Event()
result = [False]
client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id="campussafe-zone-b-check")
client.tls_set(ca_certs=ca)
client.username_pw_set(env["ANCHOR_MQTT_USERNAME"], env["ANCHOR_MQTT_PASSWORD"])
def connected(client, userdata, flags, reason_code, properties):
    result[0] = reason_code == 0
    accepted.set()
client.on_connect = connected
client.connect(host, 8883, keepalive=10)
client.loop_start()
try:
    if not accepted.wait(8) or not result[0]:
        raise SystemExit("Zone B MQTT authentication failed")
finally:
    client.disconnect()
    client.loop_stop()
print("Zone B MQTT credentials authenticated")
""")
    return run(pi4, f"{PI4_HOME}/.venv/bin/python {verifier}", sudo=True, timeout=35)


def install(pi4_ip: str, pi5_ip: str):
    with connect(pi4_ip) as pi4, connect(pi5_ip) as pi5:
        preflight(pi4, pi5, pi5_ip)
        print("Verified Pi 4 and Pi 5; preserving both network uplinks and other FullBus services")
        password = secrets.token_urlsafe(32)
        backup = f"/etc/mosquitto/.campussafe.passwd-zone-b-{secrets.token_hex(6)}"
        stage4 = stage5 = sftp4 = sftp5 = None
        changed5 = changed4 = backed_up = False
        pi5_anchor_was_active = run(
            pi5, "systemctl is-active campussafe-anchor 2>/dev/null || true"
        ) == "active"
        try:
            sftp5 = pi5.open_sftp()
            sftp4 = pi4.open_sftp()
            stage5 = Stage(sftp5, sftp5.normalize("."))
            stage4 = Stage(sftp4, sftp4.normalize("."))

            changed5 = True
            create_tls(pi5, stage5, pi5_ip)
            run(pi5, f"cp -a {PI5_PASSWD} {backup}", sudo=True)
            backed_up = True
            ensure_broker_user(pi5, stage5, "anchor_2", password)
            run(pi5, "systemctl restart mosquitto", sudo=True)
            if run(pi5, "systemctl is-active mosquitto") != "active":
                raise RuntimeError("Pi 5 MQTT broker failed to restart with TLS")
            if pi5_anchor_was_active:
                run(pi5, "systemctl start campussafe-anchor", sudo=True)

            changed4 = True
            ca_cert = run(pi5, f"cat {PI5_TLS}/ca.crt", sudo=True)
            install_pi4(pi4, stage4, ca_cert, password, pi5_ip)
            print(verify_connection(pi4, stage4))
            print("Pi 4 anchor:", run(pi4, f"systemctl is-active {SERVICE}"))
            print("Pi 5 services:", run(pi5, "systemctl is-active campussafe mosquitto"))
            try:
                run(pi5, f"rm -f {backup}", sudo=True)
            except Exception:
                print("Pi 5 backup cleanup needs attention")
            print("Zone B installation complete; allow one full UTC minute for metrics")
        except Exception:
            print("Zone B installation failed; restoring pre-existing services")
            if changed4:
                try:
                    run(pi4, f"sh -c 'systemctl disable --now {SERVICE} "
                        "2>/dev/null || true'", sudo=True)
                    run(pi4, f"rm -f {PI4_ENV} {PI4_CA} {PI4_SERVICE}", sudo=True)
                    run(pi4, "systemctl daemon-reload", sudo=True)
                    run(pi4, f"rm -rf {PI4_HOME}", sudo=True)
                    run(pi4, "rmdir /etc/campussafe 2>/dev/null || true", sudo=True)
                except Exception as exc:
                    print("Pi 4 rollback needs attention:", type(exc).__name__)
            if changed5:
                try:
                    run(pi5, f"rm -f {PI5_LISTENER}", sudo=True)
                    run(pi5, f"rm -f {PI5_DROPIN}", sudo=True)
                    run(pi5, "systemctl daemon-reload", sudo=True)
                    if backed_up:
                        run(pi5, f"cp -a {backup} {PI5_PASSWD}", sudo=True)
                    run(pi5, "systemctl restart mosquitto", sudo=True)
                    if pi5_anchor_was_active:
                        run(pi5, "systemctl start campussafe-anchor", sudo=True)
                    run(pi5, f"rm -rf {PI5_TLS}", sudo=True)
                    run(pi5, "rmdir /etc/systemd/system/mosquitto.service.d "
                        "2>/dev/null || true", sudo=True)
                    if backed_up:
                        run(pi5, f"rm -f {backup}", sudo=True)
                except Exception as exc:
                    print("Pi 5 broker rollback needs attention:", type(exc).__name__)
            raise
        finally:
            for stage in (stage4, stage5):
                if stage is not None:
                    stage.cleanup()
            if sftp4 is not None:
                sftp4.close()
            if sftp5 is not None:
                sftp5.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("pi4", help="Pi 4 Tailscale IPv4 address")
    parser.add_argument("pi5", help="Pi 5 broker Tailscale IPv4 address")
    args = parser.parse_args()
    install(args.pi4, args.pi5)
