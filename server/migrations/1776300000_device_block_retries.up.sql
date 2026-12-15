-- Device blocks that failed (Redis unreachable at logout or account recovery).
-- The auth service retries each one with backoff until it succeeds, or until
-- `until`, when every token issued to the device has expired anyway and the
-- row is dropped. Logout itself never waits on this.
CREATE TABLE device_block_retries (
    device_id       TEXT PRIMARY KEY,
    until           TIMESTAMPTZ NOT NULL,
    attempts        INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_device_block_retries_next ON device_block_retries (next_attempt_at);
