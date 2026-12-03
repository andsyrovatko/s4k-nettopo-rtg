-- Fail2Ban user lockout, IP ban tracking, and lockout exemption

ALTER TABLE users ADD COLUMN failed_login_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN last_failed_login_at INTEGER;
ALTER TABLE users ADD COLUMN locked_until INTEGER;
ALTER TABLE users ADD COLUMN lockout_exempt INTEGER NOT NULL DEFAULT 0;

CREATE TABLE ip_login_blocks (
  ip              TEXT    PRIMARY KEY,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  last_failed_at  INTEGER NOT NULL,
  blocked_until   INTEGER,
  last_username   TEXT,
  updated_at      INTEGER NOT NULL
);

CREATE INDEX idx_ip_login_blocks_blocked_until ON ip_login_blocks (blocked_until);
