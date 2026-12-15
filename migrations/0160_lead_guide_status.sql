-- What a free guide signup said about where they are with the cruise: planning, soon (ready to book soon) or booked.
-- Asked on the guide builder at mvascruisedeals.com/plan. It shows as a tag on the lead board's card and places the
-- card when the person is new. Blank means nobody asked (a lead from before the question, or any other form).
ALTER TABLE clients ADD COLUMN lead_guide_status TEXT;
