import os
from dataclasses import dataclass
from datetime import datetime, timezone


@dataclass(frozen=True)
class Settings:
    db_path: str = "campussafe.sqlite3"
    mqtt_host: str = "127.0.0.1"
    mqtt_port: int = 1883
    mqtt_username: str = ""
    mqtt_password: str = ""
    mqtt_ca_file: str = ""
    supabase_url: str = ""
    supabase_anon_key: str = ""
    supabase_service_key: str = ""
    operator_emails: tuple[str, ...] = ()
    drill_code: str = ""
    drill_code_expires: datetime | None = None
    enable_mqtt: bool = True

    @classmethod
    def from_env(cls) -> "Settings":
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
            supabase_anon_key=os.getenv("SUPABASE_ANON_KEY", ""),
            supabase_service_key=os.getenv("SUPABASE_SERVICE_ROLE_KEY", ""),
            operator_emails=tuple(
                email.strip().lower()
                for email in os.getenv("CAMPUSSAFE_OPERATOR_EMAILS", "").split(",")
                if email.strip()
            ),
            drill_code=os.getenv("CAMPUSSAFE_DRILL_CODE", ""),
            drill_code_expires=parsed,
        )

    def accepts_drill_code(self, code: str) -> bool:
        import hmac

        return (
            bool(self.drill_code)
            and self.drill_code_expires is not None
            and datetime.now(timezone.utc) < self.drill_code_expires
            and hmac.compare_digest(code, self.drill_code)
        )
