-- How many days before the supplier's final payment date an agency asks its clients to pay. 0 is the supplier's own date. With 3, the
-- automatic final payment emails count from the earlier day: the first goes 10 days before the supplier's date and says it is due in
-- 7, the second goes 5 days before it. Set by an owner on the Client emails page.
ALTER TABLE agencies ADD COLUMN final_pay_early_days INTEGER NOT NULL DEFAULT 0;
