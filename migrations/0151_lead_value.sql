-- A rough dollar figure on a lead, typed in by hand, for somebody who is not worth a full quote yet. Shown on the board
-- and in the list until a real quote exists for them, which takes its place. Blank means nobody has put a figure on them.
ALTER TABLE clients ADD COLUMN lead_value_cents INTEGER;
