-- Phase two of an advisor's own books: a mileage log, and expenses that repeat.
--
-- Private to the advisor like the rest of the books: every statement names user_id, and the handlers refuse a session working
-- inside somebody else's account. Nothing here is read by an owner screen, a report or an export.
--
-- Miles are kept in tenths of a mile and the rate in tenths of a cent per mile (72.5 cents is 725), so the deduction is whole
-- number arithmetic: round(miles_x10 * rate_tenths / 100) cents. The rate is kept on each drive because the IRS changes it, and
-- a drive made at last year's rate must not change when this year's is entered.
CREATE TABLE IF NOT EXISTS advisor_mileage (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL,
  driven_on    TEXT NOT NULL,          -- ISO day
  miles_x10    INTEGER NOT NULL,
  rate_tenths  INTEGER NOT NULL,
  purpose      TEXT NOT NULL,          -- the business reason, which is what makes mileage deductible
  route        TEXT,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_advisor_mileage_user ON advisor_mileage (user_id, driven_on);

-- An expense that comes round on its own: a subscription, a phone plan, dues. The entries it makes are ordinary expenses with
-- recurring_id set, added up to today whenever the advisor opens their books. last_made_on is how far it has got, so an entry the
-- advisor deleted is not put back.
CREATE TABLE IF NOT EXISTS advisor_recurring_expenses (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL,
  category     TEXT NOT NULL,
  vendor       TEXT,
  note         TEXT,
  amount_cents INTEGER NOT NULL,
  frequency    TEXT NOT NULL,          -- weekly | monthly | quarterly | yearly
  start_on     TEXT NOT NULL,
  end_on       TEXT,
  last_made_on TEXT,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_advisor_recurring_user ON advisor_recurring_expenses (user_id);

ALTER TABLE advisor_expenses ADD COLUMN recurring_id TEXT;
-- One entry per repeating expense per day, however many times the books are opened at once.
CREATE UNIQUE INDEX IF NOT EXISTS idx_advisor_expenses_recurring ON advisor_expenses (recurring_id, spent_on) WHERE recurring_id IS NOT NULL;
