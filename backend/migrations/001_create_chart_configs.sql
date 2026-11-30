CREATE TABLE IF NOT EXISTS chart_configs (
    ticker TEXT PRIMARY KEY,
    schema_version INTEGER NOT NULL DEFAULT 1,
    options JSONB NOT NULL DEFAULT '{"poc_all": false, "poc_high": false}'::jsonb,
    drawings JSONB NOT NULL DEFAULT '[]'::jsonb,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
