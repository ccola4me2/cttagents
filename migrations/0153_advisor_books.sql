-- An advisor's own books: what they spent in the business, and income that did not come through the portal.
--
-- Advisors are independent agents, so their expenses are their own and nobody else's business. These two tables are read and
-- written by the advisor they belong to and by nothing else: no owner screen, no report, no act-as session, no export. Every
-- statement that touches them names user_id, and the handlers refuse a session that is sitting in somebody else's seat.
--
-- The commission side is not stored here. It is read from the payouts the agency recorded to the advisor, so the two cannot
-- disagree.
CREATE TABLE IF NOT EXISTS advisor_expenses (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL,
  spent_on     TEXT NOT NULL,          -- ISO day
  amount_cents INTEGER NOT NULL,
  category     TEXT NOT NULL,          -- one of the keys in src/ledger.js
  vendor       TEXT,                   -- who it was paid to
  note         TEXT,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_advisor_expenses_user ON advisor_expenses (user_id, spent_on);

CREATE TABLE IF NOT EXISTS advisor_other_income (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL,
  received_on  TEXT NOT NULL,          -- ISO day
  amount_cents INTEGER NOT NULL,
  source       TEXT NOT NULL,          -- where it came from, in the advisor's words
  note         TEXT,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_advisor_other_income_user ON advisor_other_income (user_id, received_on);
