-- Index used by the scheduled retention cleanup.
CREATE INDEX IF NOT EXISTS idx_usage_day ON usage(day);
