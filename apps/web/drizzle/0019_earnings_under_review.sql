-- Earnings that wait for a review before they are paid out.
--
-- `developers.under_review_cents` is the part of `balance_cents` that was paid from
-- granted credit and that an admin has not approved yet. A payout leaves it in the
-- balance. It is raised in the same UPDATE that raises the balance.
--
-- ORDER: APPLY, THEN DEPLOY. The new code reads the column in every payout and names it
-- in every new developer row. Code that is deployed today never names it, so applying
-- this first changes nothing.
--
-- Hand-written. Can be run again without harm. Register the hash with the 0019 row of
-- scripts/bootstrap__drizzle_migrations.sql. The maintainer applies it.

ALTER TABLE "developers" ADD COLUMN IF NOT EXISTS "under_review_cents" integer NOT NULL DEFAULT 0;
