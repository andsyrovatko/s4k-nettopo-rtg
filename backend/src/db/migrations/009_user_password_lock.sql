-- Per-user lock controlling whether the user can change their own password

ALTER TABLE users ADD COLUMN can_change_password INTEGER NOT NULL DEFAULT 1;
