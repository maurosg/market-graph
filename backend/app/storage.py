"""PostgreSQL persistence for per-ticker chart options and future drawings."""
import asyncio
import json
from typing import Any

DEFAULT_OPTIONS = {"poc_all": False, "poc_high": False}

SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS chart_configs (
    ticker TEXT PRIMARY KEY,
    schema_version INTEGER NOT NULL DEFAULT 1,
    options JSONB NOT NULL DEFAULT '{"poc_all": false, "poc_high": false}'::jsonb,
    drawings JSONB NOT NULL DEFAULT '[]'::jsonb,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
)
"""


def default_chart_config(ticker: str) -> dict[str, Any]:
    return {
        "ticker": ticker,
        "schema_version": 1,
        "options": dict(DEFAULT_OPTIONS),
        "drawings": [],
        "updated_at": None,
    }


def normalize_options(raw: dict[str, Any] | None) -> dict[str, Any]:
    merged = dict(DEFAULT_OPTIONS)
    if isinstance(raw, dict):
        merged.update(raw)
    merged["poc_all"] = bool(merged.get("poc_all", False))
    merged["poc_high"] = bool(merged.get("poc_high", False))
    return merged


class ChartConfigStore:
    """Thin PostgreSQL store (with optional in-memory fallback when DSN is unset)."""

    def __init__(self, dsn: str | None = None):
        self.dsn = (dsn or "").strip()
        self._memory: dict[str, dict[str, Any]] = {}
        self._schema_ready = False

    def _connect(self):
        import psycopg

        return psycopg.connect(self.dsn, connect_timeout=5)

    def _ensure_schema_sync(self) -> None:
        if not self.dsn or self._schema_ready:
            return
        with self._connect() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT to_regclass('public.chart_configs')"
                )
                exists = cur.fetchone()[0] is not None
                if not exists:
                    cur.execute(SCHEMA_SQL)
            conn.commit()
        self._schema_ready = True

    def _get_sync(self, ticker: str) -> dict[str, Any]:
        if not self.dsn:
            stored = self._memory.get(ticker)
            return dict(stored) if stored else default_chart_config(ticker)
        self._ensure_schema_sync()
        with self._connect() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT schema_version, options, drawings, updated_at "
                    "FROM chart_configs WHERE ticker = %s",
                    (ticker,),
                )
                row = cur.fetchone()
        if not row:
            return default_chart_config(ticker)
        schema_version, options, drawings, updated_at = row
        return {
            "ticker": ticker,
            "schema_version": int(schema_version or 1),
            "options": normalize_options(options),
            "drawings": drawings if isinstance(drawings, list) else [],
            "updated_at": updated_at.isoformat() if updated_at else None,
        }

    def _save_sync(
        self,
        ticker: str,
        schema_version: int,
        options: dict[str, Any],
        drawings: list[dict[str, Any]],
    ) -> dict[str, Any]:
        clean_options = normalize_options(options)
        if not self.dsn:
            from datetime import datetime, timezone

            record = {
                "ticker": ticker,
                "schema_version": schema_version,
                "options": clean_options,
                "drawings": drawings,
                "updated_at": datetime.now(timezone.utc).isoformat(),
            }
            self._memory[ticker] = record
            return dict(record)
        self._ensure_schema_sync()
        with self._connect() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    INSERT INTO chart_configs (ticker, schema_version, options, drawings, updated_at)
                    VALUES (%s, %s, %s::jsonb, %s::jsonb, NOW())
                    ON CONFLICT (ticker) DO UPDATE
                    SET schema_version = EXCLUDED.schema_version,
                        options = EXCLUDED.options,
                        drawings = EXCLUDED.drawings,
                        updated_at = NOW()
                    RETURNING schema_version, options, drawings, updated_at
                    """,
                    (ticker, schema_version, json.dumps(clean_options), json.dumps(drawings)),
                )
                row = cur.fetchone()
            conn.commit()
        ver, saved_options, saved_drawings, updated_at = row
        return {
            "ticker": ticker,
            "schema_version": int(ver or 1),
            "options": normalize_options(saved_options),
            "drawings": saved_drawings if isinstance(saved_drawings, list) else [],
            "updated_at": updated_at.isoformat() if updated_at else None,
        }

    async def get(self, ticker: str) -> dict[str, Any]:
        return await asyncio.to_thread(self._get_sync, ticker)

    async def save(
        self,
        ticker: str,
        schema_version: int,
        options: dict[str, Any],
        drawings: list[dict[str, Any]],
    ) -> dict[str, Any]:
        return await asyncio.to_thread(self._save_sync, ticker, schema_version, options, drawings)
