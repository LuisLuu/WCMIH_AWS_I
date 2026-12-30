ALTER TABLE telemetry_logs
ADD COLUMN IF NOT EXISTS ttft_ms INT;

-- WCM-104 PK Audit: Parent table `telemetry_logs` (004_telemetry_and_rollup_cache.sql)
-- already defines `PRIMARY KEY (id, created_at)` including the RANGE partition key.
-- PostgreSQL automatically propagates this composite PK (and its NOT NULL constraints
-- and per-partition index) to both `telemetry_logs_y2026` and `telemetry_logs_y2027`.
CREATE TABLE IF NOT EXISTS telemetry_logs_y2027 PARTITION OF telemetry_logs
    FOR VALUES FROM ('2027-01-01') TO ('2028-01-01');