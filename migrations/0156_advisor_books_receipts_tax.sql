-- Phase three of an advisor's own books: receipts kept with an expense, and what they chose about tax.
--
-- Private to the advisor like the rest of the books: every statement names user_id, and the handlers refuse a session working
-- inside somebody else's account. A receipt is a file in the private bucket under the advisor's own folder and it has no address of
-- its own: it is read only through the Worker, by the advisor it belongs to.
CREATE TABLE IF NOT EXISTS advisor_receipts (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL,
  expense_id   TEXT NOT NULL,
  r2_key       TEXT NOT NULL,
  filename     TEXT,
  content_type TEXT NOT NULL,
  bytes        INTEGER NOT NULL,
  created_at   INTEGER NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_advisor_receipts_expense ON advisor_receipts (user_id, expense_id);

-- What the advisor chose about tax. Both are theirs: the portal does not know their rate and does not give tax advice. The
-- percentage is only the share of what is left after expenses that they want to see put aside, and the reminder is the bell
-- mentioning an estimated payment date as it comes near.
CREATE TABLE IF NOT EXISTS advisor_books_settings (
  user_id        TEXT PRIMARY KEY,
  tax_reminders  INTEGER NOT NULL DEFAULT 0,
  set_aside_pct  INTEGER NOT NULL DEFAULT 0,
  updated_at     INTEGER NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);
