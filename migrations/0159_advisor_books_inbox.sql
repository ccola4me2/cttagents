-- Phase six of an advisor's own books: a receipts inbox. A receipt forwarded to the advisor's own address is kept here, with its
-- attachments, until they turn it into an expense or dismiss it.
--
-- Private like the rest of the books: every statement names user_id, nothing here is readable from an owner screen, and nothing is
-- written to the activity log. The address is its own secret token, kept in the advisor's books settings and never shown to anyone
-- working inside their account, so it is not the meeting-invite or confirmation address.
ALTER TABLE advisor_books_settings ADD COLUMN receipt_token TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_books_receipt_token ON advisor_books_settings (receipt_token) WHERE receipt_token IS NOT NULL;

CREATE TABLE IF NOT EXISTS advisor_receipt_inbox (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL,
  from_addr  TEXT,
  subject    TEXT,
  body_text  TEXT,
  guess_json TEXT,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_receipt_inbox_user ON advisor_receipt_inbox (user_id, created_at);

CREATE TABLE IF NOT EXISTS advisor_receipt_inbox_files (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL,
  inbox_id     TEXT NOT NULL,
  r2_key       TEXT NOT NULL,
  filename     TEXT,
  content_type TEXT NOT NULL,
  bytes        INTEGER NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_receipt_inbox_files ON advisor_receipt_inbox_files (user_id, inbox_id);
