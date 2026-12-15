-- Phase four of an advisor's own books: trips. A FAM trip, a conference or a client trip is named once, and expenses and drives
-- are tagged with it, so what a trip cost can be read in one place.
--
-- Private to the advisor like the rest of the books: every statement names user_id, and nothing here is readable from an owner
-- screen. Deleting a trip does not delete what was tagged with it; those entries simply go back to being untagged.
CREATE TABLE IF NOT EXISTS advisor_trips (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL,
  name       TEXT NOT NULL,
  kind       TEXT NOT NULL DEFAULT 'other',
  start_on   TEXT,
  end_on     TEXT,
  place      TEXT,
  note       TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_advisor_trips_user ON advisor_trips (user_id, start_on);

ALTER TABLE advisor_expenses ADD COLUMN trip_id TEXT;
ALTER TABLE advisor_mileage ADD COLUMN trip_id TEXT;
CREATE INDEX IF NOT EXISTS idx_advisor_expenses_trip ON advisor_expenses (user_id, trip_id);
CREATE INDEX IF NOT EXISTS idx_advisor_mileage_trip ON advisor_mileage (user_id, trip_id);
