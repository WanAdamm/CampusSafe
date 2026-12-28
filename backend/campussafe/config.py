import os
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path

from dotenv import load_dotenv

BACKEND_ENV_FILE = Path(__file__).resolve().parents[1] / ".env"


@dataclass(frozen=True)
class Settings:
    db_path: str = "campussafe.sqlite3"
    mqtt_host: str = "127.0.0.1"
    mqtt_port: int = 1883
    mqtt_username: str = ""
    mqtt_password: str = ""
    mqtt_ca_file: str = ""
    supabase_url: str = ""
    supabase_publishable_key: str = ""
    supabase_secret_key: str = ""
    operator_emails: tuple[str, ...] = ()
    drill_code: str = ""
    drill_code_expires: datetime | None = None
    enable_mqtt: bool = True
    shuttle_feed_url: str = ""
    shuttle_feed_token: str = ""
    shuttle_feed_source: str = "Approved shuttle feed"
    shuttle_poll_seconds: int = 20
    shuttle_nimbus_broker_url: str = ""
    shuttle_nimbus_topic: str = ""
    shuttle_nimbus_username: str = ""
    shuttle_nimbus_password: str = ""

    @property
    def shuttle_configured(self) -> bool:
        return bool(self.shuttle_nimbus_broker_url and self.shuttle_nimbus_topic) or bool(
            self.shuttle_feed_url
        )

    @classmethod
    def from_env(cls) -> "Settings":
        # Local backend/.env fills only unset variables; systemd env still wins in production.
        load_dotenv(BACKEND_ENV_FILE, override=False)
        expiry = os.getenv("CAMPUSSAFE_DRILL_CODE_EXPIRES", "")
        parsed = datetime.fromisoformat(expiry.replace("Z", "+00:00")) if expiry else None
        if parsed and parsed.tzinfo is None:
            raise ValueError("CAMPUSSAFE_DRILL_CODE_EXPIRES must include a timezone")
        return cls(
            db_path=os.getenv("CAMPUSSAFE_DB_PATH", cls.db_path),
            mqtt_host=os.getenv("CAMPUSSAFE_MQTT_HOST", cls.mqtt_host),
            mqtt_port=int(os.getenv("CAMPUSSAFE_MQTT_PORT", "1883")),
            mqtt_username=os.getenv("CAMPUSSAFE_MQTT_USERNAME", ""),
            mqtt_password=os.getenv("CAMPUSSAFE_MQTT_PASSWORD", ""),
            mqtt_ca_file=os.getenv("CAMPUSSAFE_MQTT_CA_FILE", ""),
            supabase_url=os.getenv("SUPABASE_URL", "").rstrip("/"),
            supabase_publishable_key=(
                os.getenv("SUPABASE_PUBLISHABLE_KEY") or os.getenv("SUPABASE_ANON_KEY", "")
            ),
            supabase_secret_key=(
                os.getenv("SUPABASE_SECRET_KEY") or os.getenv("SUPABASE_SERVICE_ROLE_KEY", "")
            ),
            operator_emails=tuple(
                email.strip().lower()
                for email in os.getenv("CAMPUSSAFE_OPERATOR_EMAILS", "").split(",")
                if email.strip()
            ),
            drill_code=os.getenv("CAMPUSSAFE_DRILL_CODE", ""),
            drill_code_expires=parsed,
            shuttle_feed_url=os.getenv("CAMPUSSAFE_SHUTTLE_FEED_URL", ""),
            shuttle_feed_token=os.getenv("CAMPUSSAFE_SHUTTLE_FEED_TOKEN", ""),
            shuttle_feed_source=os.getenv("CAMPUSSAFE_SHUTTLE_FEED_SOURCE", "Approved shuttle feed"),
            shuttle_poll_seconds=int(os.getenv("CAMPUSSAFE_SHUTTLE_POLL_SECONDS", "20")),
            shuttle_nimbus_broker_url=os.getenv("CAMPUSSAFE_SHUTTLE_NIMBUS_BROKER_URL", ""),
            shuttle_nimbus_topic=os.getenv("CAMPUSSAFE_SHUTTLE_NIMBUS_TOPIC", ""),
            shuttle_nimbus_username=os.getenv("CAMPUSSAFE_SHUTTLE_NIMBUS_USERNAME", ""),
            shuttle_nimbus_password=os.getenv("CAMPUSSAFE_SHUTTLE_NIMBUS_PASSWORD", ""),
        )

    def accepts_drill_code(self, code: str) -> bool:
        import hmac

        return (
            bool(self.drill_code)
            and self.drill_code_expires is not None
            and datetime.now(timezone.utc) < self.drill_code_expires
            and hmac.compare_digest(code, self.drill_code)
        )
