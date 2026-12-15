-- Phase five of an advisor's own books: marketing return. A marketing expense, one-off or repeating, can say which channel it was
-- spent on (the same channels a client's origin is recorded in), so the spend can be set against what clients from that channel
-- went on to book. Only marketing expenses carry one; the handlers clear it on anything else.
ALTER TABLE advisor_expenses ADD COLUMN channel TEXT;
ALTER TABLE advisor_recurring_expenses ADD COLUMN channel TEXT;
