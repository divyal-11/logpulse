-- Migration: Add event_id and unique constraint for idempotency
DO $$
BEGIN
    -- 1. Add event_id column if not exists
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns 
        WHERE table_name = 'logs_normalized' AND column_name = 'event_id'
    ) THEN
        ALTER TABLE logs_normalized ADD COLUMN event_id VARCHAR(64) NOT NULL DEFAULT 'legacy-id';
        ALTER TABLE logs_normalized ALTER COLUMN event_id DROP DEFAULT;
    END IF;

    -- 2. Add composite unique constraint if not exists
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'uq_logs_event_timestamp'
    ) THEN
        ALTER TABLE logs_normalized ADD CONSTRAINT uq_logs_event_timestamp UNIQUE (event_id, timestamp);
    END IF;
END $$;
