"""PostgreSQL persistence for per-ticker chart options and future drawings."""
import asyncio
import json
from threading import Lock
from typing import Any

DEFAULT_OPTIONS = {"poc_all": False, "poc_high": False, "poc_custom": False}
DRAWING_TYPES = ("measure", "segment", "horizontal", "rectangle", "regression", "arc", "text")
STORED_OBJECT_TYPES = ("custom_poc", *DRAWING_TYPES)

SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS chart_configs (
    ticker TEXT NOT NULL,
    exchange TEXT NOT NULL DEFAULT '',
    schema_version INTEGER NOT NULL DEFAULT 1,
    options JSONB NOT NULL DEFAULT '{"poc_all": false, "poc_high": false}'::jsonb,
    drawings JSONB NOT NULL DEFAULT '[]'::jsonb,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (ticker, exchange)
)
"""

MIGRATE_EXCHANGE_SQL = """
ALTER TABLE chart_configs ADD COLUMN IF NOT EXISTS exchange TEXT NOT NULL DEFAULT '';
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'public.chart_configs'::regclass
          AND contype = 'p'
          AND array_length(conkey, 1) = 1
    ) THEN
        ALTER TABLE chart_configs DROP CONSTRAINT chart_configs_pkey;
        ALTER TABLE chart_configs ADD PRIMARY KEY (ticker, exchange);
    END IF;
END $$;
"""

SETTINGS_SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS app_settings (
    key TEXT PRIMARY KEY,
    schema_version INTEGER NOT NULL DEFAULT 1,
    payload JSONB NOT NULL DEFAULT '{}'::jsonb,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
)
"""


def default_global_config() -> dict[str, Any]:
    return {
        "schema_version": 1,
        "line_styles": {},
        "custom_poc_defaults": {},
        "updated_at": None,
    }


def global_config_from_row(row) -> dict[str, Any]:
    if not row:
        return default_global_config()
    schema_version, payload, updated_at = row
    fields = payload if isinstance(payload, dict) else {}
    line_styles = fields.get("line_styles")
    custom_defaults = fields.get("custom_poc_defaults")
    return {
        "schema_version": int(schema_version or 1),
        "line_styles": line_styles if isinstance(line_styles, dict) else {},
        "custom_poc_defaults": custom_defaults if isinstance(custom_defaults, dict) else {},
        "updated_at": updated_at.isoformat() if updated_at else None,
    }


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
    merged["poc_custom"] = bool(merged.get("poc_custom", False))
    if "calculator" in merged and merged["calculator"] is None:
        merged.pop("calculator", None)
    return merged


class ChartConfigStore:
    """Thin PostgreSQL store (with optional in-memory fallback when DSN is unset)."""

    def __init__(self, dsn: str | None = None):
        self.dsn = (dsn or "").strip()
        self._memory: dict[str, dict[str, Any]] = {}
        self._global_memory: dict[str, Any] | None = None
        self._schema_ready = False
        self._memory_lock = Lock()

    def _patch_sync(
        self, ticker: str, options: dict[str, bool],
        drawing_id: str | None, drawing: dict[str, Any] | None, target_type: str | None,
        exchange: str = "",
    ) -> dict[str, Any]:
        def apply(record):
            merged_options = {**normalize_options(record["options"]), **options}
            if "calculator" in merged_options and merged_options["calculator"] is None:
                merged_options.pop("calculator", None)
            record["options"] = merged_options
            if drawing_id is not None:
                drawings = list(record["drawings"])
                index = next((
                    index for index, item in enumerate(drawings)
                    if isinstance(item, dict) and item.get("id") == drawing_id
                    and item.get("type") in STORED_OBJECT_TYPES
                ), len(drawings))
                if index < len(drawings):
                    if target_type and drawings[index].get("type") != target_type:
                        raise ValueError("Il tipo di oggetto non corrisponde.")
                    drawings[index:index + 1] = [] if drawing is None else [drawing]
                elif drawing is not None:
                    if len(drawings) >= 500:
                        raise ValueError("Limite dei disegni raggiunto.")
                    drawings.append(drawing)
                record["drawings"] = drawings
            return record

        if not self.dsn:
            with self._memory_lock:
                record = apply(self._get_sync(ticker, exchange))
                return self._save_sync(ticker, record["schema_version"], record["options"], record["drawings"], exchange)

        self._ensure_schema_sync()
        with self._connect() as conn, conn.cursor() as cur:
            cur.execute(
                "INSERT INTO chart_configs (ticker, exchange) VALUES (%s, %s) ON CONFLICT DO NOTHING",
                (ticker, exchange),
            )
            cur.execute(
                "SELECT schema_version, options, drawings FROM chart_configs WHERE ticker = %s AND exchange = %s FOR UPDATE",
                (ticker, exchange),
            )
            version, stored_options, drawings = cur.fetchone()
            record = apply({
                "ticker": ticker, "schema_version": version, "options": stored_options,
                "drawings": drawings if isinstance(drawings, list) else [],
            })
            cur.execute(
                "UPDATE chart_configs SET options = %s::jsonb, drawings = %s::jsonb, updated_at = NOW() "
                "WHERE ticker = %s AND exchange = %s RETURNING updated_at",
                (json.dumps(record["options"]), json.dumps(record["drawings"]), ticker, exchange),
            )
            record["updated_at"] = cur.fetchone()[0].isoformat()
            return record

    async def patch(
        self, ticker: str, options: dict[str, bool],
        drawing_id: str | None = None, drawing: dict[str, Any] | None = None, target_type: str | None = None,
        exchange: str = "",
    ) -> dict[str, Any]:
        return await asyncio.to_thread(self._patch_sync, ticker, options, drawing_id, drawing, target_type, exchange)

    def _connect(self):
        import psycopg

        return psycopg.connect(self.dsn, connect_timeout=5)

    def _ensure_schema_sync(self) -> None:
        if not self.dsn or self._schema_ready:
            return
        with self._connect() as conn:
            with conn.cursor() as cur:
                cur.execute("SELECT to_regclass('public.chart_configs')")
                if cur.fetchone()[0] is None:
                    cur.execute(SCHEMA_SQL)
                else:
                    cur.execute(MIGRATE_EXCHANGE_SQL)
                cur.execute("SELECT to_regclass('public.app_settings')")
                if cur.fetchone()[0] is None:
                    cur.execute(SETTINGS_SCHEMA_SQL)
            conn.commit()
        self._schema_ready = True

    def _mem_key(self, ticker: str, exchange: str = "") -> str:
        return f"{ticker}@{exchange}" if exchange else ticker

    def _get_sync(self, ticker: str, exchange: str = "") -> dict[str, Any]:
        if not self.dsn:
            stored = self._memory.get(self._mem_key(ticker, exchange))
            return dict(stored) if stored else default_chart_config(ticker)
        self._ensure_schema_sync()
        with self._connect() as conn:
            with conn.cursor() as cur:
                if exchange:
                    cur.execute(
                        "SELECT schema_version, options, drawings, updated_at "
                        "FROM chart_configs WHERE ticker = %s AND exchange = %s LIMIT 1",
                        (ticker, exchange),
                    )
                else:
                    cur.execute(
                        "SELECT schema_version, options, drawings, updated_at "
                        "FROM chart_configs WHERE ticker = %s ORDER BY (exchange = '') DESC LIMIT 1",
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
        exchange: str = "",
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
            self._memory[self._mem_key(ticker, exchange)] = record
            return dict(record)
        self._ensure_schema_sync()
        with self._connect() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    INSERT INTO chart_configs (ticker, exchange, schema_version, options, drawings, updated_at)
                    VALUES (%s, %s, %s, %s::jsonb, %s::jsonb, NOW())
                    ON CONFLICT (ticker, exchange) DO UPDATE
                    SET schema_version = EXCLUDED.schema_version,
                        options = EXCLUDED.options,
                        drawings = EXCLUDED.drawings,
                        updated_at = NOW()
                    RETURNING schema_version, options, drawings, updated_at
                    """,
                    (ticker, exchange, schema_version, json.dumps(clean_options), json.dumps(drawings)),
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

    async def get(self, ticker: str, exchange: str = "") -> dict[str, Any]:
        return await asyncio.to_thread(self._get_sync, ticker, exchange)

    async def save(
        self,
        ticker: str,
        schema_version: int,
        options: dict[str, Any],
        drawings: list[dict[str, Any]],
        exchange: str = "",
    ) -> dict[str, Any]:
        return await asyncio.to_thread(self._save_sync, ticker, schema_version, options, drawings, exchange)

    def _get_global_sync(self) -> dict[str, Any]:
        if not self.dsn:
            return dict(self._global_memory) if self._global_memory else default_global_config()
        self._ensure_schema_sync()
        with self._connect() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT schema_version, payload, updated_at FROM app_settings WHERE key = 'global'"
                )
                row = cur.fetchone()
        return global_config_from_row(row)

    def _save_global_sync(self, schema_version: int, line_styles: dict[str, Any],
                          custom_poc_defaults: dict[str, Any] | None) -> dict[str, Any]:
        payload = {"line_styles": line_styles}
        if custom_poc_defaults is not None:
            payload["custom_poc_defaults"] = custom_poc_defaults
        if not self.dsn:
            from datetime import datetime, timezone

            with self._memory_lock:
                record = {
                    **(self._global_memory or default_global_config()),
                    **payload,
                    "schema_version": schema_version,
                    "updated_at": datetime.now(timezone.utc).isoformat(),
                }
                self._global_memory = record
                return dict(record)
        self._ensure_schema_sync()
        with self._connect() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    INSERT INTO app_settings (key, schema_version, payload, updated_at)
                    VALUES ('global', %s, %s::jsonb, NOW())
                    ON CONFLICT (key) DO UPDATE
                    SET schema_version = EXCLUDED.schema_version,
                        payload = app_settings.payload || EXCLUDED.payload,
                        updated_at = NOW()
                    RETURNING schema_version, payload, updated_at
                    """,
                    (schema_version, json.dumps(payload)),
                )
                row = cur.fetchone()
            conn.commit()
        return global_config_from_row(row)

    async def get_global(self) -> dict[str, Any]:
        return await asyncio.to_thread(self._get_global_sync)

    async def save_global(self, schema_version: int, line_styles: dict[str, Any],
                          custom_poc_defaults: dict[str, Any] | None = None) -> dict[str, Any]:
        return await asyncio.to_thread(self._save_global_sync, schema_version, line_styles, custom_poc_defaults)
