-- "Vendor ACH" is a way of recording a payout: the vendor deposits the advisor's share straight to them, which is how the
-- platform owner is paid. The payouts already recorded to the platform owner were all of that kind, so they are filed
-- under it, and "Bank transfer" is now called ACH. Nothing else about a payout changes: not its day, amount or lines.
UPDATE advisor_payouts
   SET method = 'vendor_ach'
 WHERE user_id IN (SELECT id FROM users WHERE platform_owner = 1)
   AND COALESCE(method, '') <> 'vendor_ach';
