"""Deploy the drill gateway to a verified, otherwise unused Raspberry Pi 5.

Example: python backend/tools/deploy_pi.py 100.x.y.z
Reads RASPBERRY_PASS from the project's untracked .env. Never prints secrets.
"""

import argparse
import hashlib
import secrets
import shlex
from pathlib import Path

from pi_probe import connect, password


BACKEND = Path(__file__).resolve().parents[1]
TARGET = "/opt/campussafe"


def run(client, command: str, *, sudo: bool = False, timeout: int = 180):
    if sudo:
        # Force a prompt so a cached sudo ticket cannot close stdin before we send it.
        command = "sudo -k -S -p '' " + command
    stdin, stdout, stderr = client.exec_command(command, timeout=timeout)
    if sudo:
        stdin.write(password() + "\n")
        stdin.flush()
    output = stdout.read().decode(errors="replace").strip()
    error = stderr.read().decode(errors="replace").strip()
    code = stdout.channel.recv_exit_status()
    if code:
        # Commands never put the SSH or MQTT password on the command line.
        raise RuntimeError(f"Remote command failed ({code}): {command}\n{error[-1500:]}")
    return output


def upload(sftp, source: Path, destination: str, mode=0o644):
    sftp.put(str(source), destination)
    sftp.chmod(destination, mode)


def put_text(sftp, path: str, text: str, mode=0o600):
    with sftp.open(path, "w") as handle:
        handle.write(text)
    sftp.chmod(path, mode)


def deploy(host: str, resume: bool = False):
    with connect(host) as client:
        model = run(client, "tr -d '\\000' </proc/device-tree/model")
        if "Raspberry Pi 5" not in model:
            raise RuntimeError(f"Refusing deployment: target is {model}")
        existing = run(client, "test -e /opt/campussafe && echo present || echo absent")
        sftp = client.open_sftp()
        if existing != "absent":
            if not resume:
                raise RuntimeError("Target /opt/campussafe already exists; inspect before updating it")
            deployed = run(client, "find /opt/campussafe -type f 2>/dev/null")
            if run(client, "systemctl is-active campussafe 2>/dev/null || true") == "active":
                raise RuntimeError("Refusing to resume an active installation")
            for remote_path in filter(None, deployed.splitlines()):
                source = BACKEND / "campussafe" / Path(remote_path).name
                if (
                    not remote_path.startswith(f"{TARGET}/backend/campussafe/")
                    or not source.is_file()
                ):
                    raise RuntimeError(f"Unknown file in partial install: {remote_path}")
                with sftp.open(remote_path, "rb") as handle:
                    if hashlib.sha256(handle.read()).digest() != hashlib.sha256(
                        source.read_bytes()
                    ).digest():
                        raise RuntimeError(f"Partial install was changed: {remote_path}")
        print(f"Verified {model} at {host}; deploying to new /opt/campussafe")

        stage = f"{sftp.normalize('.')}/.campussafe-stage-{secrets.token_hex(8)}"
        sftp.mkdir(stage, mode=0o700)
        files = {}
        try:
            for source in (
                *sorted((BACKEND / "campussafe").glob("*.py")),
                BACKEND / "requirements.txt",
                BACKEND / "deploy" / "campussafe.service",
                BACKEND / "deploy" / "mosquitto.acl.example",
            ):
                dest = f"{stage}/{source.name}"
                upload(sftp, source, dest)
                files[source.name] = dest

            mqtt_password = secrets.token_urlsafe(32)
            put_text(sftp, f"{stage}/mqtt-plaintext", f"gateway:{mqtt_password}\n")
            files["mqtt-plaintext"] = f"{stage}/mqtt-plaintext"
            put_text(sftp, f"{stage}/gateway.env", "\n".join((
                "CAMPUSSAFE_DB_PATH=/var/lib/campussafe/gateway.sqlite3",
                "CAMPUSSAFE_MQTT_HOST=127.0.0.1",
                "CAMPUSSAFE_MQTT_PORT=1883",
                "CAMPUSSAFE_MQTT_USERNAME=gateway",
                f"CAMPUSSAFE_MQTT_PASSWORD={mqtt_password}",
                "CAMPUSSAFE_DRILL_CODE=",
                "CAMPUSSAFE_OPERATOR_EMAILS=",
                "SUPABASE_URL=",
                "SUPABASE_ANON_KEY=",
                "SUPABASE_SERVICE_ROLE_KEY=",
                "",
            )))
            files["gateway.env"] = f"{stage}/gateway.env"
            put_text(sftp, f"{stage}/mosquitto.conf", "\n".join((
                "# Loopback only. Add a separately approved TLS listener for remote nodes.",
                "listener 1883 127.0.0.1",
                "allow_anonymous false",
                "password_file /etc/mosquitto/campussafe.passwd",
                "acl_file /etc/mosquitto/campussafe.acl",
                "",
            )), mode=0o644)
            files["mosquitto.conf"] = f"{stage}/mosquitto.conf"

            print("Installing Mosquitto and Python venv support...")
            run(client, "apt-get update -qq", sudo=True, timeout=600)
            run(client, "apt-get install -y -qq mosquitto python3-venv",
                sudo=True, timeout=600)
            run(client, "sh -c 'id -u campussafe >/dev/null 2>&1 || "
                "useradd --system --home-dir /var/lib/campussafe "
                "--shell /usr/sbin/nologin campussafe'", sudo=True)
            for command in (
                "install -d -o root -g root -m 755 /opt/campussafe/backend/campussafe",
                "install -d -o campussafe -g campussafe -m 750 /var/lib/campussafe",
                "install -d -o root -g campussafe -m 750 /etc/campussafe",
            ):
                run(client, command, sudo=True)
            for name in sorted(path.name for path in (BACKEND / "campussafe").glob("*.py")):
                run(client, f"install -m 644 {shlex.quote(files[name])} "
                    f"{TARGET}/backend/campussafe/{name}", sudo=True)
            run(client, f"install -m 644 {shlex.quote(files['requirements.txt'])} "
                f"{TARGET}/backend/requirements.txt", sudo=True)
            run(client, f"install -o root -g campussafe -m 640 "
                f"{shlex.quote(files['gateway.env'])} /etc/campussafe/gateway.env", sudo=True)
            run(client, f"install -o root -g mosquitto -m 640 "
                f"{shlex.quote(files['mqtt-plaintext'])} "
                "/etc/mosquitto/campussafe.passwd", sudo=True)
            run(client, "mosquitto_passwd -U /etc/mosquitto/campussafe.passwd", sudo=True)
            run(client, f"install -m 644 {shlex.quote(files['mosquitto.acl.example'])} "
                "/etc/mosquitto/campussafe.acl", sudo=True)
            run(client, f"install -m 644 {shlex.quote(files['mosquitto.conf'])} "
                "/etc/mosquitto/conf.d/campussafe.conf", sudo=True)
            run(client, "systemctl enable --now mosquitto", sudo=True)
            run(client, "systemctl restart mosquitto", sudo=True)
            print("Installing gateway Python dependencies...")
            run(client, f"python3 -m venv {TARGET}/.venv", sudo=True)
            run(client, f"{TARGET}/.venv/bin/python -m pip install -q --no-input "
                f"-r {TARGET}/backend/requirements.txt", sudo=True, timeout=600)
            run(client, f"install -m 644 {shlex.quote(files['campussafe.service'])} "
                "/etc/systemd/system/campussafe.service", sudo=True)
            run(client, "systemctl daemon-reload", sudo=True)
            run(client, "systemctl enable --now campussafe", sudo=True)
            print("Pi 5 local health:", run(
                client, "curl -fsS --retry 5 --retry-connrefused --retry-delay 1 "
                "http://127.0.0.1:8000/healthz",
            ))
            print("Services:", run(client, "systemctl is-active mosquitto campussafe"))
        finally:
            # Remove only this script's private, uniquely named staging files.
            for dest in files.values():
                try:
                    sftp.remove(dest)
                except OSError:
                    pass
            try:
                sftp.rmdir(stage)
            except OSError:
                pass
            sftp.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("host", help="Verified Raspberry Pi 5 Tailscale IP")
    parser.add_argument("--resume", action="store_true", help="Resume empty directory from failed first install")
    args = parser.parse_args()
    deploy(args.host, args.resume)
