"""Read-only Pi inspection over Tailscale, using the local untracked .env password."""

import argparse
from pathlib import Path

import paramiko


def password() -> str:
    env_file = Path(__file__).resolve().parents[2] / ".env"
    for line in env_file.read_text(encoding="utf-8").splitlines():
        if line.startswith("RASPBERRY_PASS="):
            value = line.partition("=")[2].strip().strip("\"'")
            if value:
                return value
    raise RuntimeError("RASPBERRY_PASS is missing from the project .env")


def connect(host: str) -> paramiko.SSHClient:
    client = paramiko.SSHClient()
    client.load_host_keys(str(Path.home() / ".ssh" / "known_hosts"))
    client.set_missing_host_key_policy(paramiko.RejectPolicy())
    client.connect(
        host, username="wanadam", password=password(),
        look_for_keys=False, allow_agent=False, timeout=8,
        auth_timeout=8, banner_timeout=8,
    )
    return client


def inspect(host: str):
    print(f"\n{host}:")
    with connect(host) as client:
        is_pi5 = "Raspberry Pi 5" in client.exec_command(
            "tr -d '\\000' </proc/device-tree/model", timeout=10
        )[1].read().decode(errors="replace")
        commands = {
            "model": "tr -d '\\000' </proc/device-tree/model",
            "system": "grep PRETTY_NAME /etc/os-release | head -1",
            "architecture": "uname -m",
            "python": "python3 --version",
            "pip": "python3 -m pip --version 2>/dev/null || true",
            "mosquitto_binary": "command -v mosquitto || true",
            "mosquitto_package": "dpkg-query -W -f='${Status} ${Version}\\n' mosquitto 2>/dev/null || true",
            "fastapi": "python3 -c 'import fastapi; print(fastapi.__version__)' 2>/dev/null || true",
            "broker": "systemctl is-active mosquitto 2>/dev/null || true",
            "gateway": "systemctl is-active campussafe 2>/dev/null || true",
            "tailnet": "tailscale ip -4 2>/dev/null || true",
            "serve": "tailscale serve status 2>/dev/null | head -4",
            "sudo": "sudo -n true >/dev/null 2>&1 && echo passwordless || echo password-required",
            "project_dirs": "ls -ld /opt/campussafe /etc/campussafe /var/lib/campussafe 2>/dev/null || true",
            "project_files": "find /opt/campussafe -maxdepth 3 -type f 2>/dev/null | head -15",
            "ports": "ss -ltn | grep -E ':1883|:8883|:8000|:443' || true",
            "api": "curl -fsS --max-time 3 http://127.0.0.1:8000/healthz 2>/dev/null || true",
            "disk": "df -h / | tail -1",
        }
        for label, command in commands.items():
            _, stdout, stderr = client.exec_command(command, timeout=10)
            output = stdout.read().decode(errors="replace").strip()
            error = stderr.read().decode(errors="replace").strip()
            print(f"  {label}: {output or error or 'unavailable'}")
        if is_pi5:
            stdin, stdout, stderr = client.exec_command("sudo -S -p '' id -un", timeout=10)
            stdin.write(password() + "\n")
            stdin.flush()
            result = stdout.read().decode(errors="replace").strip()
            print(f"  sudo_check: {result if stdout.channel.recv_exit_status() == 0 else 'denied'}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("peers", nargs="+", help="Tailscale IPs or names")
    for peer in parser.parse_args().peers:
        try:
            inspect(peer)
        except (OSError, paramiko.SSHException) as exc:
            print(f"  {peer}: connection failed ({type(exc).__name__})")
