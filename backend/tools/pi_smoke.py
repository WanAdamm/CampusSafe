"""Read-only gateway and broker authentication check on the verified Pi 5."""

import argparse
import shlex

from deploy_pi import run
from pi_probe import connect


MQTT_CHECK = """
from pathlib import Path
from threading import Event
import paho.mqtt.client as mqtt

settings = dict(line.split("=", 1) for line in
    Path("/etc/campussafe/gateway.env").read_text().splitlines() if "=" in line)
ready = Event()
accepted = [False]
client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2)
client.username_pw_set(settings["CAMPUSSAFE_MQTT_USERNAME"],
                       settings["CAMPUSSAFE_MQTT_PASSWORD"])
def connected(client, userdata, flags, reason_code, properties):
    accepted[0] = reason_code == 0
    ready.set()
client.on_connect = connected
client.connect("127.0.0.1", 1883, keepalive=10)
client.loop_start()
if not ready.wait(5) or not accepted[0]:
    raise SystemExit("MQTT authentication failed")
client.disconnect()
client.loop_stop()
print("MQTT authenticated locally")
"""


def smoke(host: str):
    with connect(host) as client:
        if "Raspberry Pi 5" not in run(client, "tr -d '\\000' </proc/device-tree/model"):
            raise RuntimeError("Refusing to test a non-Pi-5 host")
        print(run(client, "curl -fsS http://127.0.0.1:8000/healthz"))
        print(run(client, f"-u campussafe /opt/campussafe/.venv/bin/python -c "
              f"{shlex.quote(MQTT_CHECK)}", sudo=True))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("host", help="Verified Raspberry Pi 5 Tailscale IP")
    smoke(parser.parse_args().host)
