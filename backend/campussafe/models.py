from datetime import datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

EVENT_ID_PATTERN = (
    r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-4[0-9a-fA-F]{3}-"
    r"[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$"
)


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Envelope(StrictModel):
    schema_version: Literal[1]
    event_id: str = Field(pattern=EVENT_ID_PATTERN)
    node_id: str = Field(pattern=r"^[a-z0-9_]{2,32}$")
    timestamp: datetime

    @model_validator(mode="after")
    def timestamp_has_timezone(self):
        if self.timestamp.tzinfo is None:
            raise ValueError("timestamp must include a timezone")
        return self


class PostSOS(Envelope):
    pir_motion: bool | None = None


class Metric(Envelope):
    zone_id: Literal["zone_a", "zone_b", "zone_c"]
    window_start: datetime
    wifi_count: int | None = Field(default=None, ge=0, le=100000)
    ble_count: int | None = Field(default=None, ge=0, le=100000)
    wifi_healthy: bool = False
    ble_healthy: bool = False

    @model_validator(mode="after")
    def valid_window(self):
        if self.window_start.tzinfo is None:
            raise ValueError("window_start must include a timezone")
        if self.window_start.utcoffset().total_seconds() != 0:
            raise ValueError("window_start must be UTC")
        if self.window_start.second or self.window_start.microsecond:
            raise ValueError("window_start must align to a minute")
        if self.wifi_healthy and self.wifi_count is None:
            raise ValueError("healthy Wi-Fi requires a count")
        if self.ble_healthy and self.ble_count is None:
            raise ValueError("healthy BLE requires a count")
        return self


class Health(Envelope):
    online: bool


class PhoneSOS(StrictModel):
    event_id: str = Field(pattern=EVENT_ID_PATTERN)
    drill_code: str = Field(min_length=1, max_length=128)
    test_id: str = Field(min_length=1, max_length=32, pattern=r"^[A-Za-z0-9_-]+$")
    zone_id: Literal["zone_a", "zone_b", "zone_c"] | None = None
    latitude: float | None = Field(default=None, ge=-90, le=90)
    longitude: float | None = Field(default=None, ge=-180, le=180)
    accuracy_m: float | None = Field(default=None, ge=0, le=100000)

    @model_validator(mode="after")
    def valid_location(self):
        if (self.latitude is None) != (self.longitude is None):
            raise ValueError("latitude and longitude must be provided together")
        if self.accuracy_m is not None and self.latitude is None:
            raise ValueError("accuracy requires coordinates")
        return self


class Baseline(StrictModel):
    wifi: float | None = Field(default=None, gt=0)
    ble: float | None = Field(default=None, gt=0)


class DevicePin(StrictModel):
    latitude: float = Field(ge=-90, le=90, allow_inf_nan=False)
    longitude: float = Field(ge=-180, le=180, allow_inf_nan=False)
