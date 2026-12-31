-- What a group asks of a sign-up beyond the usual, and its payment dates for a room priced by the stay; and what each person
-- answered. See src/groupsignup.js.
ALTER TABLE travel_groups ADD COLUMN signup_json TEXT;
ALTER TABLE group_registrations ADD COLUMN answers_json TEXT;
