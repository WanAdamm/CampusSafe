import sys
from pathlib import Path


TOOLS = Path(__file__).resolve().parents[1] / "tools"
sys.path.insert(0, str(TOOLS))

from deploy_pi import tailscale_broker_dropin  # noqa: E402


def test_tailscale_broker_dropin_waits_for_tailnet_ip_before_mosquitto():
    text = tailscale_broker_dropin("100.78.102.3")
    assert "Wants=tailscaled.service" in text
    assert "After=tailscaled.service" in text
    assert "StartLimitIntervalSec=0" in text
    assert "Restart=always" in text
    assert "ExecStartPre=/usr/bin/timeout 90 /bin/sh -c 'until " in text
    assert 'grep -Fq "inet 100.78.102.3/"' in text
    assert "dev tailscale0" in text
    assert "bind_interface" not in text


def test_pi4_provisioning_and_pi5_updates_install_the_wait_dropin():
    deploy_pi4 = (TOOLS / "deploy_pi4.py").read_text()
    assert "install_tailscale_broker_dropin(pi5, stage, pi5_ip)" in deploy_pi4
    deploy_pi = (TOOLS / "deploy_pi.py").read_text()
    assert "install_tailscale_broker_dropin(client, stage, pi5_ip)" in deploy_pi
