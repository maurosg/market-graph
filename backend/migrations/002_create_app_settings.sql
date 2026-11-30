CREATE TABLE IF NOT EXISTS app_settings (
    key TEXT PRIMARY KEY,
    schema_version INTEGER NOT NULL DEFAULT 1,
    payload JSONB NOT NULL DEFAULT '{}'::jsonb,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
