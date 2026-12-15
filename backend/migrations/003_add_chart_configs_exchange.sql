ALTER TABLE chart_configs ADD COLUMN IF NOT EXISTS exchange TEXT NOT NULL DEFAULT '';
ALTER TABLE chart_configs DROP CONSTRAINT IF EXISTS chart_configs_pkey;
ALTER TABLE chart_configs ADD PRIMARY KEY (ticker, exchange);
