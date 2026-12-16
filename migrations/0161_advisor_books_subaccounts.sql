-- Sub-accounts for an advisor's own expenses: an optional second level under a category, so a FAM trip can be told apart as fare,
-- air, hotel and meals, and marketing as web, ads and print. The lists live in src/ledger.js; the handlers keep a sub-account only
-- when it is on the list of the category it is saved with. Existing entries have none, which the books show as not sorted.
ALTER TABLE advisor_expenses ADD COLUMN subcategory TEXT;
ALTER TABLE advisor_recurring_expenses ADD COLUMN subcategory TEXT;
