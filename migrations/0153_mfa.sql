-- Two-step sign-in. Optional until the date the portal sets, then required.
--
-- One row per person who has started setting it up. A row with enabled = 0 is a
-- setup that was started and never confirmed, or a person who skipped the
-- prompt: it holds no promise about how they sign in. The secret is sealed with
-- the same AES-GCM scheme as passports, never stored in the clear.
CREATE TABLE IF NOT EXISTS mfa_factors (
  user_id        TEXT PRIMARY KEY,
  secret_sealed  TEXT,
  enabled        INTEGER NOT NULL DEFAULT 0,
  enrolled_at    INTEGER,
  -- The last 30 second step a code was accepted for, so one code cannot be used twice.
  last_step      INTEGER NOT NULL DEFAULT 0,
  -- A JSON list of sha256 hashes of the backup codes still unused.
  backup_hashes  TEXT,
  -- The dashboard prompt stays away until this moment after somebody skips it.
  skipped_until  INTEGER,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);

-- A password that was right and a second step that has not happened yet. The id
-- is the sha256 of a token the page holds in memory. No session exists until the
-- second step is passed.
CREATE TABLE IF NOT EXISTS mfa_challenges (
  id               TEXT PRIMARY KEY,
  user_id          TEXT NOT NULL,
  -- 'login' for somebody with it on, 'enrol' for somebody who must turn it on first.
  kind             TEXT NOT NULL DEFAULT 'login',
  created_at       INTEGER NOT NULL,
  expires_at       INTEGER NOT NULL,
  attempts         INTEGER NOT NULL DEFAULT 0,
  email_hash       TEXT,
  email_expires_at INTEGER,
  email_sends      INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_mfa_challenges_user ON mfa_challenges (user_id);
CREATE INDEX IF NOT EXISTS idx_mfa_challenges_expires ON mfa_challenges (expires_at);

-- Browsers that were told to remember this device. The id is the sha256 of the
-- token in an HttpOnly cookie.
CREATE TABLE IF NOT EXISTS mfa_devices (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL,
  label         TEXT,
  created_at    INTEGER NOT NULL,
  expires_at    INTEGER NOT NULL,
  last_used_at  INTEGER,
  FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_mfa_devices_user ON mfa_devices (user_id);
CREATE INDEX IF NOT EXISTS idx_mfa_devices_expires ON mfa_devices (expires_at);
