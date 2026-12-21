-- Operator email budget (src/lib/email-budget.ts). One free Resend account sends for several apps
-- (100 emails a UTC day, 3,000 a month), so the API caps its own operator emails (abuse reports,
-- contact-form messages) per UTC day, keeps half of them for abuse reports, and counts what it held
-- back. No ids, no content.
--
-- The Worker also self-heals this schema at runtime (src/lib/schema.ts); every statement here is
-- idempotent, so running it on a database that already has them is harmless.

-- Operator emails per UTC day, counted before each send, sent or not. Kept 90 days.
CREATE TABLE IF NOT EXISTS email_daily (
  day TEXT PRIMARY KEY,                       -- YYYY-MM-DD (UTC): Resend's daily quota resets at 00:00 UTC
  sent INTEGER NOT NULL DEFAULT 0,            -- every kind: abuse reports, contact messages, the summary
  inquiry_hour INTEGER,                       -- the UTC hour (0-23) inquiry_hour_sent counts
  inquiry_hour_sent INTEGER NOT NULL DEFAULT 0, -- contact-form emails in that hour
  summary_sent INTEGER NOT NULL DEFAULT 0     -- 1 once the day's waiting summary went out
);

-- Emails the budget held back, or that failed, since the last email that went out: the next one
-- says how many are waiting. The messages themselves are in abuse_reports and inquiries.
CREATE TABLE IF NOT EXISTS email_waiting (
  kind TEXT PRIMARY KEY,                      -- report | inquiry
  count INTEGER NOT NULL DEFAULT 0,
  since INTEGER NOT NULL                      -- epoch seconds: when the oldest of them arrived
);
