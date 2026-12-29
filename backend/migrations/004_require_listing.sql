DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conrelid = 'public.chart_configs'::regclass
        AND conname = 'ck_chart_configs_listing'
    ) THEN
        ALTER TABLE chart_configs ALTER COLUMN exchange DROP DEFAULT,
            ADD CONSTRAINT ck_chart_configs_listing
            CHECK (ticker ~ '[^[:space:]]' AND exchange ~ '[^[:space:]]') NOT VALID;
    END IF;
END $$;
