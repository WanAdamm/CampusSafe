"""Expose the local gateway through private Tailscale Serve (never Funnel)."""

import argparse

from deploy_pi import run
from pi_probe import connect


def expose(host: str):
    with connect(host) as client:
        model = run(client, "tr -d '\\000' </proc/device-tree/model")
        if "Raspberry Pi 5" not in model:
            raise RuntimeError(f"Refusing to configure Serve on {model}")
        if run(client, "systemctl is-active campussafe") != "active":
            raise RuntimeError("Gateway must be active before exposing it")
        status = run(client, "tailscale serve status")
        if "No serve config" not in status:
            raise RuntimeError("Existing Tailscale Serve configuration; inspect it first")
        # Some tailnets require an administrator to approve HTTPS first.
        run(client, "timeout 15s tailscale serve --bg --https=443 --yes 8000", sudo=True,
            timeout=25)
        print(run(client, "tailscale serve status"))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("host", help="Verified Raspberry Pi 5 Tailscale IP")
    expose(parser.parse_args().host)
