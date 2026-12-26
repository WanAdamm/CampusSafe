"""Read the temporary todos row using the backend's Supabase connection settings."""

import sys
from pathlib import Path

import httpx

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from campussafe.config import Settings


def main() -> int:
    settings = Settings.from_env()
    if not settings.supabase_url or not settings.supabase_publishable_key:
        print("SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY are required.")
        return 1
    with httpx.Client(timeout=20) as client:
        response = client.get(
            f"{settings.supabase_url}/rest/v1/todos",
            params={"select": "id,title"},
            headers={
                "apikey": settings.supabase_publishable_key,
                "Authorization": f"Bearer {settings.supabase_publishable_key}",
            },
        )
        response.raise_for_status()
    rows = response.json()
    print(f"Read {len(rows)} row(s) from public.todos:")
    for row in rows:
        print(f"- {row.get('title')}")
    return 0 if rows else 1


if __name__ == "__main__":
    raise SystemExit(main())
