import { type Bindings, notifyEmail, positiveSetting } from "./env";
import { utcDay } from "./usage";

/**
 * Daily budget for operator emails: abuse reports, contact-form messages, and the waiting summary.
 *
 * One free Resend account sends for several apps. Its free plan allows 100 emails a UTC day and 3,000
 * a month across all of them, and past that Resend refuses (429) instead of queueing, so a flood of
 * contact messages here could stop another app's sign-in emails. This Worker therefore caps its own
 * share, counted in D1 so that every Cloudflare location sees the same count:
 *
 * - EMAIL_DAILY_LIMIT (default 20) emails per UTC day, every kind together: at most 620 a month.
 *   Every attempt counts, sent or not, so the cap holds even when Resend's answer is lost.
 * - Abuse reports go first: contact-form emails stop once half of the day's budget is used, so the
 *   other half is always there for reports.
 * - INQUIRY_EMAIL_HOURLY_LIMIT (default 5) contact-form emails per UTC hour, site-wide, so one burst
 *   can't use up the day's contact share at once.
 *
 * Nothing is lost at a cap: every message is stored in D1 (abuse_reports, inquiries) before its email
 * is tried. An email the budget holds back, or one that fails, isn't retried. It's counted in
 * email_waiting instead, and the next email that goes out says how many are waiting. The cron also
 * sends one summary a day while any are, so they surface even when nothing else is sent.
 */

export type EmailKind = "report" | "inquiry";

export const DEFAULT_EMAIL_DAILY_LIMIT = 20;
export const DEFAULT_INQUIRY_EMAIL_HOURLY_LIMIT = 5;
/** Daily email counts are kept this long (only today's are enforced). */
export const EMAIL_DAILY_RETENTION_DAYS = 90;

const RESEND_EMAILS_URL = "https://api.resend.com/emails";

export type EmailBudget = { daily: number; inquiryDaily: number; inquiryHourly: number };

export function emailBudget(env: Bindings): EmailBudget {
  const daily = Math.floor(positiveSetting("EMAIL_DAILY_LIMIT", env.EMAIL_DAILY_LIMIT, DEFAULT_EMAIL_DAILY_LIMIT));
  return {
    daily,
    inquiryDaily: Math.floor(daily / 2),
    inquiryHourly: Math.floor(
      positiveSetting("INQUIRY_EMAIL_HOURLY_LIMIT", env.INQUIRY_EMAIL_HOURLY_LIMIT, DEFAULT_INQUIRY_EMAIL_HOURLY_LIMIT),
    ),
  };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Counts one email against today's budget before it's sent. False, with nothing counted, when the
 * budget has no room for it. One statement each, so parallel requests can't overshoot. Fails closed.
 */
async function reserve(env: Bindings, kind: EmailKind | "summary", nowMs: number): Promise<boolean> {
  const budget = emailBudget(env);
  const day = utcDay(nowMs);
  const statement =
    kind === "inquiry"
      ? env.DB.prepare(
          `INSERT INTO email_daily (day, sent, inquiry_hour, inquiry_hour_sent) SELECT ?1, 1, ?2, 1 WHERE ?3 >= 1 AND ?4 >= 1
           ON CONFLICT(day) DO UPDATE SET
             sent = sent + 1,
             inquiry_hour = ?2,
             inquiry_hour_sent = CASE WHEN inquiry_hour = ?2 THEN inquiry_hour_sent + 1 ELSE 1 END
           WHERE sent < ?3 AND (inquiry_hour IS NOT ?2 OR inquiry_hour_sent < ?4)
           RETURNING sent`,
        ).bind(day, new Date(nowMs).getUTCHours(), budget.inquiryDaily, budget.inquiryHourly)
      : kind === "report"
        ? env.DB.prepare(
            `INSERT INTO email_daily (day, sent) SELECT ?1, 1 WHERE ?2 >= 1
             ON CONFLICT(day) DO UPDATE SET sent = sent + 1 WHERE sent < ?2
             RETURNING sent`,
          ).bind(day, budget.daily)
        : env.DB.prepare(
            `INSERT INTO email_daily (day, sent, summary_sent) SELECT ?1, 1, 1 WHERE ?2 >= 1
             ON CONFLICT(day) DO UPDATE SET sent = sent + 1, summary_sent = 1 WHERE sent < ?2 AND summary_sent = 0
             RETURNING sent`,
          ).bind(day, budget.daily);
  try {
    return !!(await statement.first<{ sent: number }>());
  } catch (error) {
    console.error(`Email budget unavailable, so the ${kind} email is held back:`, errorText(error));
    return false;
  }
}

const KIND_NAMES: Record<EmailKind, [one: string, many: string]> = {
  report: ["abuse report", "abuse reports"],
  inquiry: ["contact message", "contact messages"],
};

type Waiting = { kind: EmailKind; count: number; since: number };

const WAITING_UPSERT = `INSERT INTO email_waiting (kind, count, since) VALUES (?1, ?2, ?3)
  ON CONFLICT(kind) DO UPDATE SET count = count + excluded.count, since = MIN(since, excluded.since)
  RETURNING count`;

/** Adds emails that didn't go out to the waiting counts. */
async function addWaiting(env: Bindings, rows: Waiting[]): Promise<void> {
  if (!rows.length) return;
  try {
    await env.DB.batch(rows.map((row) => env.DB.prepare(WAITING_UPSERT).bind(row.kind, row.count, row.since)));
  } catch (error) {
    console.error("Couldn't count the emails that didn't go out:", errorText(error));
  }
}

/** Counts one held-back email as waiting. Logs once per run of them, not for every message in a flood. */
async function holdBack(env: Bindings, kind: EmailKind, since: number, about: string): Promise<void> {
  try {
    const row = await env.DB.prepare(WAITING_UPSERT).bind(kind, 1, since).first<{ count: number }>();
    if (row?.count === 1) {
      console.warn(`Email budget reached: holding back ${kind} emails, starting with ${about}. They stay in D1.`);
    }
  } catch (error) {
    console.error(`Couldn't count the held-back email for ${about}:`, errorText(error));
  }
}

/** Takes every waiting count for the email about to go out. */
async function takeWaiting(env: Bindings): Promise<Waiting[]> {
  try {
    const { results } = await env.DB.prepare("DELETE FROM email_waiting RETURNING kind, count, since").all<Waiting>();
    return results.filter((row) => row.count > 0 && row.kind in KIND_NAMES);
  } catch (error) {
    console.error("Couldn't read the waiting email counts:", errorText(error));
    return [];
  }
}

/** The "N more waiting" paragraph, abuse reports first. Only counts, kinds and a time: no stored content. */
function waitingNote(waiting: Waiting[], lead: (total: number) => string): { total: number; html: string } | null {
  const rows = [...waiting].sort((a, b) => Number(b.kind === "report") - Number(a.kind === "report"));
  const total = rows.reduce((sum, row) => sum + row.count, 0);
  if (!total) return null;
  const parts = rows.map((row) => `${row.count} ${KIND_NAMES[row.kind][row.count === 1 ? 0 : 1]}`);
  const oldest = new Date(Math.min(...rows.map((row) => row.since)) * 1000).toISOString().slice(0, 16).replace("T", " ");
  return {
    total,
    html: `
    <p style="background: #fff7ed; border-left: 4px solid #ea580c; padding: 10px; margin: 0 0 16px;">
      <strong>${lead(total)}</strong> (not emailed): ${parts.join(" and ")}, since ${oldest} UTC. The email limits
      held them back, or the send failed. Each one is stored in D1 (abuse_reports, inquiries).
    </p>`,
  };
}

/** POSTs one email to Resend. True when Resend accepted it; otherwise the failure is logged. */
async function postToResend(env: Bindings, email: OperatorEmail, about: string): Promise<boolean> {
  try {
    const response = await fetch(RESEND_EMAILS_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.RESEND_API_KEY}` },
      body: JSON.stringify(email),
    });
    if (response.ok) return true;
    const detail = (await response.json().catch(() => null)) as { name?: unknown } | null;
    const kind = typeof detail?.name === "string" ? detail.name.slice(0, 64) : "unknown";
    console.error(`Resend refused the email for ${about}: HTTP ${response.status} (${kind}).`);
  } catch (error) {
    console.error(`Couldn't reach Resend to email ${about}:`, error instanceof Error ? error.name : "unknown error");
  }
  return false;
}

export type OperatorEmail = { from: string; to: string; subject: string; html: string };

/**
 * Sends one operator email if today's budget has room for its kind, adding a note when others are
 * waiting. Never throws. A held-back email, and a failed one (logged with `about`, an id and never the
 * content, and Resend's status and error type), are counted as waiting.
 */
export async function sendOperatorEmail(env: Bindings, kind: EmailKind, email: OperatorEmail, about: string): Promise<void> {
  if (!env.RESEND_API_KEY) return;
  const nowMs = Date.now();
  const since = Math.floor(nowMs / 1000);
  if (!(await reserve(env, kind, nowMs))) {
    await holdBack(env, kind, since, about);
    return;
  }
  const waiting = await takeWaiting(env);
  const note = waitingNote(waiting, (total) => `${total} more waiting`);
  const outgoing = note ? { ...email, subject: `${email.subject} (${note.total} more waiting)`, html: `${note.html}${email.html}` } : email;
  if (await postToResend(env, outgoing, about)) return;
  await addWaiting(env, [...waiting, { kind, count: 1, since }]);
}

/**
 * Run by the cron. While emails are waiting, sends one summary a day, with an abuse report's
 * priority, so held-back reports surface even on a day when nothing else is sent.
 */
export async function sendWaitingSummary(env: Bindings): Promise<void> {
  if (!env.RESEND_API_KEY) return;
  try {
    if (!(await env.DB.prepare("SELECT 1 AS waiting FROM email_waiting WHERE count > 0 LIMIT 1").first())) return;
  } catch (error) {
    console.error("Couldn't check for waiting emails:", errorText(error));
    return;
  }
  if (!(await reserve(env, "summary", Date.now()))) return;
  const waiting = await takeWaiting(env);
  const note = waitingNote(waiting, (total) => `${total} waiting`);
  if (!note) return;
  const html = `
    <h2>Messages waiting</h2>
    ${note.html}
    <p style="font-size: 11px; color: #71717a;">Sent at most once a day while messages are waiting. The limits are
    EMAIL_DAILY_LIMIT and INQUIRY_EMAIL_HOURLY_LIMIT in the API's wrangler.toml; contact messages stop at half the daily
    limit, so abuse reports always get through.</p>
  `;
  const summary: OperatorEmail = {
    ...notifyEmail(env, "reports", "ProtectedShare Reports"),
    subject: `${note.total} ${note.total === 1 ? "message" : "messages"} waiting (not emailed)`,
    html,
  };
  if (!(await postToResend(env, summary, "the waiting summary"))) await addWaiting(env, waiting);
}
