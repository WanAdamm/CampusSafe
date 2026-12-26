"""Attach only Zone C to the isolated GCP broker; leave Pi listeners untouched."""

import secrets
import shutil
import socket
import ssl
import subprocess
from pathlib import Path

from deploy_pi import run
from pi_probe import connect


PROJECT = "lab-8-cpc357"
ZONE = "us-central1-a"
VM = "cpc357-lab-vm"
HOST = "136.115.20.248"
BRIDGE = "/etc/mosquitto/conf.d/zz-campussafe-cloud-bridge.conf"
CA = "/etc/mosquitto/campussafe-cloud-ca.crt"


def vm_read(path: str) -> str:
    result = subprocess.run(
        [shutil.which("gcloud.cmd") or "gcloud", "compute", "ssh", VM,
         f"--project={PROJECT}", f"--zone={ZONE}",
         "--quiet", f"--command=sudo cat {path}"],
        capture_output=True, text=True, check=True, timeout=45,
    )
    return result.stdout


def main():
    ca = vm_read("/etc/campussafe-cloud/ca.crt")
    values = dict(line.split("=", 1) for line in
                  vm_read("/etc/campussafe-cloud/credentials").splitlines())
    password = values["BRIDGE_PASSWORD"]
    with socket.create_connection((HOST, 8883), timeout=8) as connection:
        with ssl.create_default_context(cadata=ca).wrap_socket(
            connection, server_hostname=HOST
        ):
            pass
    print("VM TLS certificate and public-IP SAN verified")
    with connect("100.78.102.3") as pi:
        if run(pi, "systemctl is-active mosquitto campussafe").splitlines() != [
            "active", "active"
        ]:
            raise RuntimeError("Pi gateway/broker not healthy")
        if run(pi, f"test ! -e {BRIDGE} && test ! -e {CA}", sudo=True) != "":
            raise RuntimeError("Unexpected existing bridge files")
        config = (Path(__file__).resolve().parents[1] /
                  "deploy/mosquitto-gcp-bridge.conf.example").read_text()
        config = config.replace("VM_PUBLIC_DNS_OR_IP", HOST).replace(
            "REPLACE_WITH_PRIVATE_PASSWORD", password
        )
        temp = f"/tmp/campussafe-cloud-{secrets.token_hex(8)}"
        with pi.open_sftp() as sftp:
            with sftp.open(temp + ".conf", "w") as file:
                file.write(config)
            with sftp.open(temp + ".crt", "w") as file:
                file.write(ca)
        try:
            run(pi, f"sh -c 'install -o root -g root -m 600 {temp}.conf {BRIDGE} "
                    f"&& install -o root -g root -m 644 {temp}.crt {CA}'",
                sudo=True)
            try:
                run(pi, "systemctl restart mosquitto && "
                        "systemctl is-active mosquitto campussafe", sudo=True)
                print("Pi bridge installed; original gateway and broker active")
            except Exception:
                run(pi, f"sh -c 'rm -f {BRIDGE} {CA} && systemctl restart mosquitto'",
                    sudo=True)
                raise
        finally:
            with pi.open_sftp() as sftp:
                sftp.remove(temp + ".conf")
                sftp.remove(temp + ".crt")


if __name__ == "__main__":
    main()
