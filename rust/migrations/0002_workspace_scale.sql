CREATE INDEX IF NOT EXISTS workspace_sessions_expires_at_idx
    ON workspace_sessions (expires_at);
