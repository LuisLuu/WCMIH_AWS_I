CREATE TABLE IF NOT EXISTS model_failover_events (
    id BIGSERIAL PRIMARY KEY,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    stream_id UUID NOT NULL,
    from_model VARCHAR(100) NOT NULL,
    to_model VARCHAR(100) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_model_failover_events_user_created
    ON model_failover_events(user_id, created_at);
