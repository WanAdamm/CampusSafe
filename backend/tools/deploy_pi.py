"""Deploy or safely update the drill gateway on a verified Raspberry Pi 5.

Examples:
  python backend/tools/deploy_pi.py 100.x.y.z
  python backend/tools/deploy_pi.py 100.x.y.z --update --configure-from-env
  python backend/tools/deploy_pi.py 100.x.y.z --resume

Reads RASPBERRY_PASS from the project's untracked .env. Never prints secrets.
An update replaces application files (gateway Python package and the web UI/PWA)
and preserves /etc/campussafe/gateway.env unless --configure-from-env is given.
"""

import argparse
import hashlib
import ipaddress
import secrets
from datetime import datetime, timezone
from pathlib import Path

from pi_probe import connect, password


BACKEND = Path(__file__).resolve().parents[1]
TARGET = "/opt/campussafe"
REMOTE_BACKEND = f"{TARGET}/backend"
SERVICE_FILE = "/etc/systemd/system/campussafe.service"
ENV_FILE = "/etc/campussafe/gateway.env"
ANCHOR_SERVICE_FILE = "/etc/systemd/system/campussafe-anchor.service"
ANCHOR_ENV_FILE = "/etc/campussafe/anchor.env"
ANCHOR_USER = "anchor_1"
ANCHOR_SERVICE = "campussafe-anchor"
REMOTE_TLS_LISTENER = "/etc/mosquitto/conf.d/zz-campussafe-remote.conf"
MOSQUITTO_DROPIN_DIR = "/etc/systemd/system/mosquitto.service.d"
MOSQUITTO_TAILSCALE_DROPIN = f"{MOSQUITTO_DROPIN_DIR}/campussafe-tailscale.conf"

# Only these values may be copied deliberately from the workstation's backend/.env.
# The MQTT password, database path, and service networking stay under the Pi's own config.
CONFIG_OVERRIDE_KEYS = (
    "SUPABASE_URL",
    "SUPABASE_PUBLISHABLE_KEY",
    "SUPABASE_ANON_KEY",
    "SUPABASE_SECRET_KEY",
    "CAMPUSSAFE_OPERATOR_EMAILS",
    "CAMPUSSAFE_DRILL_CODE",
    "CAMPUSSAFE_DRILL_CODE_EXPIRES",
)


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


def tailscale_broker_dropin(pi5_ip: str) -> str:
    """Wait for the tailnet IPv4 before binding the TLS listener at boot."""
    ipaddress.IPv4Address(pi5_ip)
    return "\n".join((
        "[Unit]",
        "Wants=tailscaled.service",
        "After=tailscaled.service",
        "StartLimitIntervalSec=0",
        "",
        "[Service]",
        "Restart=always",
        "RestartSec=2",
        # The address appears after tailscaled starts. Without waiting, mosquitto
        # exits on boot and systemd's five rapid restarts exhaust the start limit.
        "ExecStartPre=/usr/bin/timeout 90 /bin/sh -c 'until "
        "/usr/sbin/ip -4 -o addr show dev tailscale0 2>/dev/null | "
        f"grep -Fq \"inet {pi5_ip}/\"; do sleep 1; done'",
        "",
    ))


def install_tailscale_broker_dropin(client, stage: "Stage", pi5_ip: str) -> None:
    dropin = stage.add_text(
        "mosquitto-tailscale.conf", tailscale_broker_dropin(pi5_ip), mode=0o644
    )
    run(client, f"install -d -o root -g root -m 755 {MOSQUITTO_DROPIN_DIR}", sudo=True)
    run(client, f"install -o root -g root -m 644 {dropin} {MOSQUITTO_TAILSCALE_DROPIN}",
        sudo=True)


def upload(sftp, source: Path, destination: str, mode=0o644):
    sftp.put(str(source), destination)
    sftp.chmod(destination, mode)


def put_text(sftp, path: str, text: str, mode=0o600):
    with sftp.open(path, "w") as handle:
        handle.write(text)
    sftp.chmod(path, mode)


def parse_env_text(text: str) -> dict[str, str]:
    values: dict[str, str] = {}
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        if line.startswith("export "):
            line = line[len("export "):].lstrip()
        key, _, value = line.partition("=")
        key = key.strip()
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
            value = value[1:-1]
        values[key] = value
    return values


def parse_env_file(path: Path) -> dict[str, str]:
    if not path.is_file():
        return {}
    return parse_env_text(path.read_text(encoding="utf-8"))


def local_config_overrides() -> dict[str, str]:
    local = parse_env_file(BACKEND / ".env")
    return {
        key: local[key]
        for key in CONFIG_OVERRIDE_KEYS
        if local.get(key)
    }


def merge_env_text(existing: str, overrides: dict[str, str]) -> str:
    lines = existing.splitlines()
    result: list[str] = []
    seen: set[str] = set()
    for line in lines:
        stripped = line.strip()
        if stripped and not stripped.startswith("#") and "=" in line:
            key = line.split("=", 1)[0].strip()
            if key in overrides:
                result.append(f"{key}={overrides[key]}")
                seen.add(key)
                continue
        result.append(line)
    for key, value in overrides.items():
        if key not in seen:
            result.append(f"{key}={value}")
    return "\n".join(result) + "\n"


def anchor_env_template(mqtt_password: str) -> str:
    return "\n".join((
        f"ANCHOR_NODE_ID={ANCHOR_USER}",
        "ANCHOR_ZONE_ID=zone_a",
        "ANCHOR_MQTT_HOST=127.0.0.1",
        "ANCHOR_MQTT_PORT=1883",
        f"ANCHOR_MQTT_USERNAME={ANCHOR_USER}",
        f"ANCHOR_MQTT_PASSWORD={mqtt_password}",
        "ANCHOR_BLE_HCI=hci0",
        "ANCHOR_HEALTH_SECONDS=30",
        "",
    ))


def mosquitto_user_exists(client, username: str) -> bool:
    return run(
        client,
        f"sh -c 'grep -q \"^{username}:\" /etc/mosquitto/campussafe.passwd "
        "&& echo yes || echo no'",
        sudo=True,
    ) == "yes"


def ensure_broker_user(client, stage: "Stage", username: str, password: str) -> None:
    """Add one Mosquitto user in place, leaving existing password hashes untouched.

    mosquitto_passwd -U would re-hash already-hashed entries and break existing
    accounts, so prompt it through stdin from a private staged password file.
    """
    secret = stage.add_text(f"passwd-{username}", f"{password}\n", mode=0o600)
    script = stage.add_text(f"add-user-{username}", "\n".join((
        "set -eu",
        f"pw=$(cat '{secret}')",
        f"printf '%s\\n%s\\n' \"$pw\" \"$pw\" | "
        f"mosquitto_passwd /etc/mosquitto/campussafe.passwd '{username}'",
        "",
    )), mode=0o700)
    run(client, f"sh {script}", sudo=True)
    run(
        client,
        "sh -c 'chown root:mosquitto /etc/mosquitto/campussafe.passwd && "
        "chmod 640 /etc/mosquitto/campussafe.passwd'",
        sudo=True,
    )


def app_files() -> list[Path]:
    """Gateway Python modules plus the self-hosted dashboard/PWA files under web/."""
    root = BACKEND / "campussafe"
    files: list[Path] = []
    for path in sorted(root.rglob("*")):
        if not path.is_file():
            continue
        relative = path.relative_to(root)
        if any(part in {"__pycache__", ".pytest_cache"} for part in relative.parts):
            continue
        if path.suffix in {".pyc", ".pyo"}:
            continue
        if relative.parts[0] == "web" or (len(relative.parts) == 1 and path.suffix == ".py"):
            files.append(path)
    return files


class Stage:
    """Private remote staging directory; all paths are removed in cleanup()."""

    def __init__(self, sftp, home: str):
        self.sftp = sftp
        self.path = f"{home}/.campussafe-stage-{secrets.token_hex(8)}"
        sftp.mkdir(self.path, mode=0o700)
        self.files: list[str] = []
        self.dirs: list[str] = [self.path]
        self._known_dirs = {self.path}

    def ensure_dir(self, remote_dir: str):
        if remote_dir in self._known_dirs:
            return
        parent = remote_dir.rsplit("/", 1)[0]
        self.ensure_dir(parent)
        self.sftp.mkdir(remote_dir, mode=0o700)
        self._known_dirs.add(remote_dir)
        self.dirs.append(remote_dir)

    def add_file(self, source: Path, relative: str, mode=0o644) -> str:
        remote = f"{self.path}/{relative}"
        self.ensure_dir(remote.rsplit("/", 1)[0])
        upload(self.sftp, source, remote, mode)
        self.files.append(remote)
        return remote

    def add_text(self, relative: str, text: str, mode=0o600) -> str:
        remote = f"{self.path}/{relative}"
        self.ensure_dir(remote.rsplit("/", 1)[0])
        put_text(self.sftp, remote, text, mode)
        self.files.append(remote)
        return remote

    def cleanup(self):
        for remote in self.files:
            try:
                self.sftp.remove(remote)
            except OSError:
                pass
        for remote_dir in reversed(self.dirs):
            try:
                self.sftp.rmdir(remote_dir)
            except OSError:
                pass


def stage_payload(stage: Stage, *, mqtt_password: str | None, env_text: str | None,
                  include_mosquitto_files: bool,
                  anchor_env_text: str | None = None,
                  anchor_password: str | None = None) -> dict[str, str]:
    """Upload the gateway package, web assets, and installer payloads into a private stage."""
    files: dict[str, str] = {}
    for source in app_files():
        relative = source.relative_to(BACKEND / "campussafe").as_posix()
        files[f"app/{relative}"] = stage.add_file(source, f"campussafe/{relative}")
    files["requirements.txt"] = stage.add_file(
        BACKEND / "requirements.txt", "requirements.txt"
    )
    files["service"] = stage.add_file(
        BACKEND / "deploy" / "campussafe.service", "campussafe.service"
    )
    files["anchor_service"] = stage.add_file(
        BACKEND / "deploy" / "campussafe-anchor.service", "campussafe-anchor.service"
    )
    if include_mosquitto_files:
        files["acl"] = stage.add_file(
            BACKEND / "deploy" / "mosquitto.acl.example", "mosquitto.acl.example"
        )
        files["mosquitto.conf"] = stage.add_text(
            "mosquitto.conf",
            "\n".join((
                "# Loopback only. Add a separately approved TLS listener for remote nodes.",
                "listener 1883 127.0.0.1",
                "allow_anonymous false",
                "password_file /etc/mosquitto/campussafe.passwd",
                "acl_file /etc/mosquitto/campussafe.acl",
                "",
            )),
            mode=0o644,
        )
        if mqtt_password is not None:
            plaintext = f"gateway:{mqtt_password}\n"
            if anchor_password is not None:
                plaintext += f"{ANCHOR_USER}:{anchor_password}\n"
            files["mqtt-plaintext"] = stage.add_text("mqtt-plaintext", plaintext)
    if env_text is not None:
        files["env"] = stage.add_text("gateway.env", env_text)
    if anchor_env_text is not None:
        files["anchor_env"] = stage.add_text("anchor.env", anchor_env_text)
    return files


def app_install_dirs() -> list[str]:
    """Relative directories inside the gateway package, shallow to deep."""
    dirs: set[str] = set()
    for source in app_files():
        relative = source.relative_to(BACKEND / "campussafe")
        parent = relative.parent
        while str(parent) not in {".", ""}:
            dirs.add(parent.as_posix())
            parent = parent.parent
    return sorted(dirs, key=lambda value: (value.count("/"), value))


def install_app_tree(client, files: dict[str, str], destination: str):
    """Install a clean gateway package tree owned by root with web/ static files readable."""
    run(client, f"install -d -o root -g root -m 755 {destination}", sudo=True)
    for relative_dir in app_install_dirs():
        run(client, f"install -d -o root -g root -m 755 "
                    f"{destination}/{relative_dir}", sudo=True)
    for key, staged in files.items():
        if not key.startswith("app/"):
            continue
        relative = key[len("app/"):]
        run(client, f"install -m 644 {staged} {destination}/{relative}", sudo=True)


def remote_sha256(client, remote_path: str, *, sudo=False) -> str:
    command = f"sha256sum {remote_path} 2>/dev/null || true"
    output = run(client, command, sudo=sudo)
    return output.split()[0] if output else ""


def local_sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def health_check(client) -> str:
    return run(
        client,
        "curl -fsS --retry 8 --retry-connrefused --retry-delay 1 --max-time 4 "
        "http://127.0.0.1:8000/healthz",
        timeout=60,
    )


def fresh_env_text(configure_from_env: bool) -> tuple[str, dict[str, str]]:
    template_lines = [
        "CAMPUSSAFE_DB_PATH=/var/lib/campussafe/gateway.sqlite3",
        "CAMPUSSAFE_MQTT_HOST=127.0.0.1",
        "CAMPUSSAFE_MQTT_PORT=1883",
        "CAMPUSSAFE_MQTT_USERNAME=gateway",
        "CAMPUSSAFE_MQTT_PASSWORD=__MQTT_PASSWORD__",
        "CAMPUSSAFE_DRILL_CODE=",
        "CAMPUSSAFE_DRILL_CODE_EXPIRES=",
        "CAMPUSSAFE_OPERATOR_EMAILS=",
        "SUPABASE_URL=",
        "SUPABASE_PUBLISHABLE_KEY=",
        "SUPABASE_SECRET_KEY=",
    ]
    return "\n".join(template_lines) + "\n", {}


def deploy_new(client, *, resume: bool, configure_from_env: bool):
    existing = run(client, "test -e /opt/campussafe && echo present || echo absent")
    if existing != "absent" and not resume:
        raise RuntimeError("Target /opt/campussafe already exists; inspect before updating it")
    if existing == "absent" and resume:
        raise RuntimeError("No existing /opt/campussafe installation to resume")
    if resume:
        deployed = run(client, "find /opt/campussafe -type f 2>/dev/null")
        local_root = BACKEND / "campussafe"
        for remote_path in filter(None, deployed.splitlines()):
            prefix = f"{REMOTE_BACKEND}/campussafe/"
            relative = remote_path[len(prefix):] if remote_path.startswith(prefix) else ""
            if relative and relative.startswith("web/"):
                source = local_root / relative
            elif relative and "/" not in relative and relative.endswith(".py"):
                source = local_root / relative
            else:
                raise RuntimeError(f"Unknown file in partial install: {remote_path}")
            if not source.is_file():
                raise RuntimeError(f"Unknown file in partial install: {remote_path}")
            with client.open_sftp() as check_sftp:
                with check_sftp.open(remote_path, "rb") as handle:
                    if hashlib.sha256(handle.read()).digest() != hashlib.sha256(
                        source.read_bytes()
                    ).digest():
                        raise RuntimeError(f"Partial install was changed: {remote_path}")
        if run(client, "systemctl is-active campussafe 2>/dev/null || true") == "active":
            raise RuntimeError("Refusing to resume an active installation")

    print(f"Deploying to new {TARGET} on {client.get_transport().getpeername()[0]}")
    overrides: dict[str, str] = {}
    if configure_from_env:
        overrides = local_config_overrides()
        if not overrides:
            raise RuntimeError("No configurable Supabase/operator/drill values found in backend/.env")
        print("Configuring from backend/.env:", ", ".join(sorted(overrides)))

    sftp = client.open_sftp()
    stage = None
    try:
        home = sftp.normalize(".")
        stage = Stage(sftp, home)
        mqtt_password = secrets.token_urlsafe(32)
        anchor_password = secrets.token_urlsafe(32)
        env_template, _ = fresh_env_text(configure_from_env)
        env_with_placeholder = env_template.replace("__MQTT_PASSWORD__", mqtt_password)
        if overrides:
            env_with_placeholder = merge_env_text(env_with_placeholder, overrides)
        files = stage_payload(
            stage,
            mqtt_password=mqtt_password,
            env_text=env_with_placeholder,
            include_mosquitto_files=True,
            anchor_env_text=anchor_env_template(anchor_password),
            anchor_password=anchor_password,
        )

        print("Installing Mosquitto and Python venv support...")
        run(client, "apt-get update -qq", sudo=True, timeout=600)
        run(client, "apt-get install -y -qq mosquitto python3-venv bluez iw",
            sudo=True, timeout=600)
        run(client, "sh -c 'id -u campussafe >/dev/null 2>&1 || "
            "useradd --system --home-dir /var/lib/campussafe "
            "--shell /usr/sbin/nologin campussafe'", sudo=True)
        for command in (
            "install -d -o root -g root -m 755 /opt/campussafe/backend",
            "install -d -o campussafe -g campussafe -m 750 /var/lib/campussafe",
            "install -d -o root -g campussafe -m 750 /etc/campussafe",
        ):
            run(client, command, sudo=True)

        install_app_tree(client, files, f"{REMOTE_BACKEND}/campussafe")
        run(client, f"install -m 644 {files['requirements.txt']} "
            f"{REMOTE_BACKEND}/requirements.txt", sudo=True)
        run(client, f"install -o root -g campussafe -m 640 "
            f"{files['env']} {ENV_FILE}", sudo=True)
        run(client, f"install -o root -g mosquitto -m 640 "
            f"{files['mqtt-plaintext']} /etc/mosquitto/campussafe.passwd", sudo=True)
        run(client, "mosquitto_passwd -U /etc/mosquitto/campussafe.passwd", sudo=True)
        run(client, f"install -m 644 {files['acl']} /etc/mosquitto/campussafe.acl", sudo=True)
        run(client, f"install -m 644 {files['mosquitto.conf']} "
            "/etc/mosquitto/conf.d/campussafe.conf", sudo=True)
        run(client, "systemctl enable --now mosquitto", sudo=True)
        run(client, "systemctl restart mosquitto", sudo=True)

        print("Installing gateway Python dependencies...")
        run(client, f"python3 -m venv {TARGET}/.venv", sudo=True)
        run(client, f"{TARGET}/.venv/bin/python -m pip install -q --no-input "
            f"-r {REMOTE_BACKEND}/requirements.txt", sudo=True, timeout=600)
        run(client, f"install -m 644 {files['service']} {SERVICE_FILE}", sudo=True)
        run(client, f"install -o root -g root -m 600 {files['anchor_env']} "
            f"{ANCHOR_ENV_FILE}", sudo=True)
        run(client, f"install -m 644 {files['anchor_service']} "
            f"{ANCHOR_SERVICE_FILE}", sudo=True)
        run(client, "systemctl daemon-reload", sudo=True)
        run(client, "systemctl enable --now campussafe", sudo=True)
        run(client, f"systemctl enable --now {ANCHOR_SERVICE}", sudo=True)
        print("Pi 5 local health:", health_check(client))
        print("Serving app + PWA:", run(
            client,
            "curl -fsS -o /dev/null -w '%{http_code} / %{http_code}' "
            "http://127.0.0.1:8000/ http://127.0.0.1:8000/sos || true",
        ))
        print("Services:", run(
            client, f"systemctl is-active mosquitto campussafe {ANCHOR_SERVICE}"
        ))
    finally:
        if stage is not None:
            stage.cleanup()
        sftp.close()


def deploy_update(client, *, configure_from_env: bool):
    token = secrets.token_hex(6)
    # /etc/campussafe is root-only, so the preflight test must run under sudo.
    existing = run(
        client,
        f"sh -c 'test -d {REMOTE_BACKEND}/campussafe && test -f {ENV_FILE} && "
        f"test -f {SERVICE_FILE} && echo yes || echo no'",
        sudo=True,
    )
    if existing != "yes":
        raise RuntimeError(
            "No complete existing installation found; run without --update for a first install"
        )

    overrides: dict[str, str] = {}
    env_text: str | None = None
    if configure_from_env:
        overrides = local_config_overrides()
        if not overrides:
            raise RuntimeError("No configurable Supabase/operator/drill values found in backend/.env")
        current_env = run(client, f"cat {ENV_FILE}", sudo=True)
        env_text = merge_env_text(current_env, overrides)
        print("Configuring from backend/.env:", ", ".join(sorted(overrides)))
    else:
        print(f"Preserving {ENV_FILE}")

    anchor_existing_text = run(
        client,
        f"sh -c 'test -f {ANCHOR_ENV_FILE} && cat {ANCHOR_ENV_FILE} || true'",
        sudo=True,
    )
    existing_anchor = parse_env_text(anchor_existing_text)
    anchor_password = existing_anchor.get("ANCHOR_MQTT_PASSWORD", "")
    if not anchor_password:
        anchor_password = secrets.token_urlsafe(32)
        existing_anchor["ANCHOR_MQTT_PASSWORD"] = anchor_password
    anchor_env_text = merge_env_text(anchor_env_template(anchor_password), existing_anchor)
    anchor_had_env = run(
        client, f"test -f {ANCHOR_ENV_FILE} && echo yes || echo no", sudo=True
    ) == "yes"
    anchor_user_present = mosquitto_user_exists(client, ANCHOR_USER)
    update_broker_password = not anchor_user_present or not bool(
        parse_env_text(anchor_existing_text).get("ANCHOR_MQTT_PASSWORD")
    )
    anchor_had_service = run(
        client, f"test -f {ANCHOR_SERVICE_FILE} && echo yes || echo no", sudo=True
    ) == "yes"
    anchor_was_active = run(
        client, f"systemctl is-active {ANCHOR_SERVICE} 2>/dev/null || true", sudo=True
    ) == "active"

    print(f"Safely updating {TARGET} on {client.get_transport().getpeername()[0]}")
    sftp = client.open_sftp()
    stage = None
    new_pkg = f"{REMOTE_BACKEND}/.campussafe-new-{token}"
    prev_pkg = f"{REMOTE_BACKEND}/.campussafe-prev-{token}"
    prev_requirements = f"{REMOTE_BACKEND}/.requirements-prev-{token}"
    prev_service = f"/etc/systemd/system/.campussafe.service-prev-{token}"
    prev_env = f"/etc/campussafe/.gateway.env-prev-{token}"
    prev_anchor_env = f"/etc/campussafe/.anchor.env-prev-{token}"
    prev_anchor_service = f"/etc/systemd/system/.campussafe-anchor.service-prev-{token}"
    prev_broker_passwd = f"/etc/mosquitto/.campussafe.passwd-prev-{token}"
    swapped = False
    env_swapped = False
    refreshed_unit = False
    pip_touched = False
    anchor_changed = False
    anchor_unit_refreshed = False
    broker_changed = False
    committed = False
    try:
        home = sftp.normalize(".")
        stage = Stage(sftp, home)
        if run(client, f"test -f {REMOTE_TLS_LISTENER} && echo yes || echo no",
               sudo=True) == "yes":
            pi5_ip = run(client, "tailscale ip -4").splitlines()[0].strip()
            install_tailscale_broker_dropin(client, stage, pi5_ip)
            print(f"Ensured mosquitto waits for tailnet {pi5_ip} at boot")
        files = stage_payload(
            stage,
            mqtt_password=None,
            env_text=env_text,
            include_mosquitto_files=False,
            anchor_env_text=anchor_env_text,
        )

        # Build the complete replacement package beside the live one before touching it.
        install_app_tree(client, files, new_pkg)

        run(client, f"cp -a {SERVICE_FILE} {prev_service}", sudo=True)
        run(client, f"install -m 644 {files['service']} {SERVICE_FILE}", sudo=True)
        refreshed_unit = True

        remote_requirements = remote_sha256(client, f"{REMOTE_BACKEND}/requirements.txt")
        new_requirements = local_sha256(BACKEND / "requirements.txt")
        if remote_requirements != new_requirements:
            # Back up the requirements list before installing, so rollback matches
            # the package that is still live if dependency installation fails.
            run(client, f"cp -a {REMOTE_BACKEND}/requirements.txt {prev_requirements}",
                sudo=True)
            pip_touched = True
            run(client, f"install -m 644 {files['requirements.txt']} "
                f"{REMOTE_BACKEND}/requirements.txt", sudo=True)
            run(client, f"{TARGET}/.venv/bin/python -m pip install -q --no-input "
                f"-r {REMOTE_BACKEND}/requirements.txt", sudo=True, timeout=600)

        if env_text is not None:
            run(client, f"install -m 600 -o root -g root {ENV_FILE} {prev_env}", sudo=True)
            run(client, f"install -m 640 -o root -g campussafe {files['env']} {ENV_FILE}",
                sudo=True)
            env_swapped = True

        run(client, "systemctl daemon-reload", sudo=True)
        if run(client, "systemctl is-active mosquitto || true", sudo=True) != "active":
            run(client, "systemctl reset-failed mosquitto || true", sudo=True)
            run(client, "systemctl start mosquitto", sudo=True)
        run(client, f"mv {REMOTE_BACKEND}/campussafe {prev_pkg}", sudo=True)
        run(client, f"mv {new_pkg} {REMOTE_BACKEND}/campussafe", sudo=True)
        swapped = True
        run(client, "systemctl restart campussafe", sudo=True)
        health = health_check(client)
        print("Pi 5 local health:", health)
        print("App routes:", run(
            client,
            "for p in / /sos /api/config /assets/dashboard.v2.js /manifest.webmanifest; do "
            "printf '%s ' \"$p\"; "
            "curl -fsS -o /dev/null -w '%{http_code}\\n' http://127.0.0.1:8000$p || true; done",
        ))

        # Install or refresh the Zone A anchor. Backups are taken only now that the
        # gateway itself is verified, so rollback can restore both services.
        if anchor_had_env:
            run(client, f"install -m 600 -o root -g root {ANCHOR_ENV_FILE} "
                f"{prev_anchor_env}", sudo=True)
        if anchor_had_service:
            run(client, f"cp -a {ANCHOR_SERVICE_FILE} {prev_anchor_service}", sudo=True)
        if update_broker_password:
            run(client, f"cp -a /etc/mosquitto/campussafe.passwd {prev_broker_passwd}",
                sudo=True)
            broker_changed = True
            ensure_broker_user(client, stage, ANCHOR_USER, anchor_password)
            run(client, "systemctl restart mosquitto", sudo=True)
        run(client, f"install -o root -g root -m 600 {files['anchor_env']} "
            f"{ANCHOR_ENV_FILE}", sudo=True)
        anchor_changed = True
        run(client, f"install -m 644 {files['anchor_service']} {ANCHOR_SERVICE_FILE}",
            sudo=True)
        anchor_unit_refreshed = True
        run(client, "systemctl daemon-reload", sudo=True)
        run(client, f"systemctl enable {ANCHOR_SERVICE}", sudo=True)
        run(client, f"systemctl restart {ANCHOR_SERVICE}", sudo=True)
        anchor_state = run(client, f"systemctl is-active {ANCHOR_SERVICE}")
        if anchor_state != "active":
            raise RuntimeError(f"{ANCHOR_SERVICE} is {anchor_state or 'unknown'} after update")
        print("Anchor service:", anchor_state)
        print("Services:", run(
            client, f"systemctl is-active mosquitto campussafe {ANCHOR_SERVICE}"
        ))

        # The new package is healthy and live. From here on, failures must not
        # trigger a rollback; clean up best-effort and report any leftovers.
        committed = True
        try:
            run(client, f"rm -rf {prev_pkg}", sudo=True)
            run(client, f"rm -f {prev_requirements} {prev_service} "
                f"{prev_anchor_env} {prev_anchor_service} {prev_broker_passwd}", sudo=True)
            if env_swapped:
                run(client, f"rm -f {prev_env}", sudo=True)
        except Exception as cleanup_error:
            print(f"Warning: update is live but backup cleanup failed: {cleanup_error}")
        print("Update complete.")
    except Exception:
        print("Update failed; attempting rollback...")
        rolled_back = False
        try:
            if swapped:
                run(client, f"rm -rf {REMOTE_BACKEND}/campussafe", sudo=True)
            if run(client, f"test -d {prev_pkg} && echo yes || echo no", sudo=True) == "yes":
                run(client, f"mv {prev_pkg} {REMOTE_BACKEND}/campussafe", sudo=True)
            if pip_touched and run(client, f"test -f {prev_requirements} && echo yes || echo no",
                                    sudo=True) == "yes":
                run(client, f"install -m 644 {prev_requirements} "
                            f"{REMOTE_BACKEND}/requirements.txt", sudo=True)
            if refreshed_unit and run(client, f"test -f {prev_service} && echo yes || echo no",
                                      sudo=True) == "yes":
                run(client, f"install -m 644 {prev_service} {SERVICE_FILE}", sudo=True)
                run(client, "systemctl daemon-reload", sudo=True)
            if env_swapped and run(client, f"test -f {prev_env} && echo yes || echo no",
                                   sudo=True) == "yes":
                run(client, f"install -m 640 -o root -g campussafe {prev_env} {ENV_FILE}",
                    sudo=True)
            if anchor_changed or anchor_unit_refreshed:
                run(client, f"systemctl stop {ANCHOR_SERVICE} 2>/dev/null || true", sudo=True)
                if anchor_had_env and run(
                    client, f"test -f {prev_anchor_env} && echo yes || echo no", sudo=True
                ) == "yes":
                    run(client, f"install -m 600 -o root -g root {prev_anchor_env} "
                        f"{ANCHOR_ENV_FILE}", sudo=True)
                elif not anchor_had_env:
                    run(client, f"rm -f {ANCHOR_ENV_FILE}", sudo=True)
                if anchor_had_service and run(
                    client, f"test -f {prev_anchor_service} && echo yes || echo no", sudo=True
                ) == "yes":
                    run(client, f"install -m 644 {prev_anchor_service} "
                        f"{ANCHOR_SERVICE_FILE}", sudo=True)
                    run(client, "systemctl daemon-reload", sudo=True)
                    run(client, f"systemctl enable {ANCHOR_SERVICE}", sudo=True)
                    if anchor_was_active:
                        run(client, f"systemctl restart {ANCHOR_SERVICE}", sudo=True)
                elif not anchor_had_service and anchor_unit_refreshed:
                    run(client, f"rm -f {ANCHOR_SERVICE_FILE}", sudo=True)
                    run(client, f"systemctl disable {ANCHOR_SERVICE} 2>/dev/null || true",
                        sudo=True)
                    run(client, "systemctl daemon-reload", sudo=True)
            if broker_changed:
                run(client, f"cp -a {prev_broker_passwd} "
                    "/etc/mosquitto/campussafe.passwd", sudo=True)
                run(client, "systemctl restart mosquitto", sudo=True)
            run(client, "systemctl restart campussafe", sudo=True)
            print("Rollback finished:", health_check(client))
            rolled_back = True
        except Exception as rollback_error:
            print(f"Rollback needs attention: {rollback_error}")
        if rolled_back:
            # The previous install is live again; remove leftover backup copies.
            try:
                run(client, f"rm -f {prev_requirements} {prev_service} {prev_env} "
                    f"{prev_anchor_env} {prev_anchor_service} {prev_broker_passwd}",
                    sudo=True)
            except Exception as cleanup_error:
                print(f"Rollback cleanup note: {cleanup_error}")
        raise
    finally:
        try:
            # Remove the staged tree if it was never swapped in (or if a committed
            # update somehow left it behind). The previous tree is kept only when a
            # rollback failed, so it can be restored manually.
            if not committed:
                run(client, f"rm -rf {new_pkg} 2>/dev/null || true", sudo=True)
        except Exception:
            pass
        if stage is not None:
            stage.cleanup()
        sftp.close()


def deploy(host: str, resume: bool = False, update: bool = False,
           configure_from_env: bool = False):
    if resume and update:
        raise RuntimeError("Choose either --resume or --update, not both")
    with connect(host) as client:
        model = run(client, "tr -d '\\000' </proc/device-tree/model")
        if "Raspberry Pi 5" not in model:
            raise RuntimeError(f"Refusing deployment: target is {model}")
        if update:
            deploy_update(client, configure_from_env=configure_from_env)
        else:
            deploy_new(client, resume=resume, configure_from_env=configure_from_env)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("host", help="Verified Raspberry Pi 5 Tailscale IP")
    parser.add_argument("--resume", action="store_true",
                        help="Resume an unchanged, inactive partial first install")
    parser.add_argument("--update", action="store_true",
                        help="Safely update app and web files on an existing install "
                             "(keeps Pi gateway.env unless --configure-from-env is also set)")
    parser.add_argument("--configure-from-env", action="store_true",
                        help="Deliberately merge non-empty Supabase/operator/drill values "
                             "from backend/.env into the Pi gateway.env (never prints secrets)")
    args = parser.parse_args()
    deploy(args.host, resume=args.resume, update=args.update,
           configure_from_env=args.configure_from_env)
