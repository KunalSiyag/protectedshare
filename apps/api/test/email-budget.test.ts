import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type Api, type ResendStub, jsonInit, startApi, startOfHourWindow, stubResend, waitForLog } from "./helpers";

/**
 * The daily email budget (lib/email-budget.ts). Each request comes from a new client IP and each report
 * names a new share, so the per-IP and per-share rate limits never apply and only the budget decides.
 */

let counter = 0;

function nextIp(): string {
  counter += 1;
  return `198.51.${Math.floor(counter / 250) % 250}.${(counter % 250) + 1}`;
}

async function sendInquiry(api: Api): Promise<string> {
  const response = await api.call(
    "/api/inquiries",
    jsonInit({ name: "Test Person", email: "person@example.com", message: "Hello there." }, { ip: nextIp() }),
  );
  expect(response.status).toBe(201);
  return ((await response.json()) as { id: string }).id;
}

/** Files an abuse report. Its email is sent after the response, so callers wait for the outcome. */
async function sendReport(api: Api): Promise<string> {
  counter += 1;
  const response = await api.call("/api/reports", jsonInit({ kind: "note", id: `share${counter}`, reason: "phishing" }, { ip: nextIp() }));
  expect(response.status).toBe(201);
  return ((await response.json()) as { id: string }).id;
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

/** Emails counted against today's budget (sent or attempted). */
async function sentToday(api: Api): Promise<number> {
  const row = await (await api.db()).prepare("SELECT sent FROM email_daily WHERE day = ?").bind(today()).first<{ sent: number }>();
  return row?.sent ?? 0;
}

/** Emails held back or failed since the last one that went out, per kind. */
async function waiting(api: Api): Promise<Record<string, number>> {
  const { results } = await (await api.db())
    .prepare("SELECT kind, count FROM email_waiting WHERE count > 0")
    .all<{ kind: string; count: number }>();
  return Object.fromEntries(results.map((row) => [row.kind, row.count]));
}

async function stored(api: Api, table: "inquiries" | "abuse_reports"): Promise<number> {
  const row = await (await api.db()).prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>();
  return row?.n ?? 0;
}

/** As if the UTC day had just changed: today's counts move to a past day. */
async function nextUtcDay(api: Api): Promise<void> {
  await (await api.db()).prepare("UPDATE email_daily SET day = '2000-01-01' WHERE day = ?").bind(today()).run();
}

/** As if the UTC hour had just changed: the hourly contact-email count belongs to another hour. */
async function nextUtcHour(api: Api): Promise<void> {
  await (await api.db()).prepare("UPDATE email_daily SET inquiry_hour = -1 WHERE day = ?").bind(today()).run();
}

type SentEmail = { from: string; to: string; subject: string; html: string };

function email(resend: ResendStub, index: number): SentEmail {
  return JSON.parse(resend.calls[index].body) as SentEmail;
}

/** Waits until the background email work matches: this many Resend calls, and these waiting counts. */
async function settled(api: Api, resend: ResendStub, calls: number, expected: Record<string, number>): Promise<void> {
  await vi.waitFor(
    async () => {
      expect(resend.calls).toHaveLength(calls);
      expect(await waiting(api)).toEqual(expected);
    },
    { timeout: 5_000 },
  );
}

/** The "(N more waiting)" count an email's subject carries, or 0. */
function carried(message: SentEmail): number {
  return Number(/\((\d+) more waiting\)$/.exec(message.subject)?.[1] ?? 0);
}

async function runCron(api: Api): Promise<void> {
  const result = await api.harness.getWorker().scheduled({ cron: "*/30 * * * *" });
  expect(result.outcome).toBe("ok");
}

describe("daily email budget (EMAIL_DAILY_LIMIT = 4, so contact mail stops at 2)", () => {
  let api: Api;
  let resend: ResendStub;

  beforeAll(async () => {
    api = await startApi({ vars: { EMAIL_DAILY_LIMIT: 4, INQUIRY_EMAIL_HOURLY_LIMIT: 10 }, secrets: { RESEND_API_KEY: "re_test_key" } });
  });

  afterAll(async () => {
    await api?.close();
  });

  beforeEach(async () => {
    await api.harness.reset();
    resend = stubResend();
    await startOfHourWindow();
  });

  afterEach(() => {
    resend.restore();
  });

  it("emails at most EMAIL_DAILY_LIMIT a UTC day and stores the rest; a new day starts a new budget", async () => {
    for (let i = 1; i <= 4; i++) {
      await sendReport(api);
      await settled(api, resend, i, {});
    }
    await sendReport(api);
    await settled(api, resend, 4, { report: 1 });
    expect(await stored(api, "abuse_reports")).toBe(5);
    expect(await sentToday(api)).toBe(4);

    await nextUtcDay(api);
    await sendReport(api);
    await settled(api, resend, 5, {});
    expect(await sentToday(api)).toBe(1);
  });

  it("holds the cap when requests arrive together, and counts every held-back email once", async () => {
    await Promise.all(Array.from({ length: 8 }, () => sendReport(api)));
    // Which emails carry the held-back ones depends on timing; each one is counted exactly once.
    await vi.waitFor(
      async () => {
        expect(resend.calls).toHaveLength(4);
        const inNotes = resend.calls.reduce((sum, _call, index) => sum + carried(email(resend, index)), 0);
        expect(inNotes + ((await waiting(api)).report ?? 0)).toBe(4);
      },
      { timeout: 5_000 },
    );
    expect(await stored(api, "abuse_reports")).toBe(8);
    expect(await sentToday(api)).toBe(4);
  });

  it("stops contact mail at half the budget and keeps the rest for abuse reports", async () => {
    await sendInquiry(api);
    await sendInquiry(api);
    await sendInquiry(api);
    await settled(api, resend, 2, { inquiry: 1 });
    expect(await stored(api, "inquiries")).toBe(3);

    // Reports still get the other half.
    await sendReport(api);
    await settled(api, resend, 3, {});
    await sendReport(api);
    await settled(api, resend, 4, {});

    // The day's budget is used up: both kinds are held back now.
    await sendReport(api);
    await settled(api, resend, 4, { report: 1 });
    await sendInquiry(api);
    await settled(api, resend, 4, { report: 1, inquiry: 1 });
    expect(await sentToday(api)).toBe(4);
  });

  it("puts reports ahead of contact mail: once reports use half the budget, contact mail waits", async () => {
    await sendReport(api);
    await settled(api, resend, 1, {});
    await sendReport(api);
    await settled(api, resend, 2, {});

    // No contact email went out today, but half the budget is used.
    await sendInquiry(api);
    await settled(api, resend, 2, { inquiry: 1 });

    await sendReport(api);
    await settled(api, resend, 3, {});
    await sendReport(api);
    await settled(api, resend, 4, {});
  });

  it("says how many more are waiting in the next email that goes out, then starts counting again", async () => {
    // Contact share used up: two contact messages wait.
    await sendInquiry(api);
    await sendInquiry(api);
    await sendInquiry(api);
    await sendInquiry(api);
    await settled(api, resend, 2, { inquiry: 2 });
    expect(email(resend, 1).subject).not.toContain("waiting");

    // The next email to go out (a report) carries the count.
    const reportId = await sendReport(api);
    await settled(api, resend, 3, {});
    const carrier = email(resend, 2);
    expect(carrier.html).toContain(reportId);
    expect(carrier.subject).toMatch(/\(2 more waiting\)$/);
    expect(carrier.html).toContain("2 more waiting</strong> (not emailed): 2 contact messages, since");

    // The budget is used up; both kinds wait over the day change, reports listed first.
    await sendReport(api);
    await settled(api, resend, 4, {});
    expect(email(resend, 3).subject).not.toContain("waiting");
    await sendInquiry(api);
    await sendReport(api);
    await settled(api, resend, 4, { inquiry: 1, report: 1 });

    await nextUtcDay(api);
    await sendInquiry(api);
    await settled(api, resend, 5, {});
    expect(email(resend, 4).subject).toMatch(/\(2 more waiting\)$/);
    expect(email(resend, 4).html).toContain("2 more waiting</strong> (not emailed): 1 abuse report and 1 contact message, since");

    // Counted once: the email after that has no note.
    await sendReport(api);
    await settled(api, resend, 6, {});
    expect(email(resend, 5).subject).not.toContain("waiting");
    expect(email(resend, 5).html).not.toContain("waiting");
  });
});

describe("hourly contact-email limit (INQUIRY_EMAIL_HOURLY_LIMIT = 2)", () => {
  let api: Api;
  let resend: ResendStub;

  beforeAll(async () => {
    api = await startApi({ vars: { EMAIL_DAILY_LIMIT: 20, INQUIRY_EMAIL_HOURLY_LIMIT: 2 }, secrets: { RESEND_API_KEY: "re_test_key" } });
  });

  afterAll(async () => {
    await api?.close();
  });

  beforeEach(async () => {
    await api.harness.reset();
    resend = stubResend();
    await startOfHourWindow();
  });

  afterEach(() => {
    resend.restore();
  });

  it("emails at most that many contact messages an hour, site-wide, and stores the rest", async () => {
    await sendInquiry(api);
    await sendInquiry(api);
    await sendInquiry(api);
    await settled(api, resend, 2, { inquiry: 1 });
    expect(await stored(api, "inquiries")).toBe(3);

    // Abuse reports don't count against the contact limit.
    await sendReport(api);
    await settled(api, resend, 3, {});
    expect(email(resend, 2).subject).toMatch(/\(1 more waiting\)$/);

    // A new hour allows two more.
    await nextUtcHour(api);
    await sendInquiry(api);
    await sendInquiry(api);
    await settled(api, resend, 5, {});
    await sendInquiry(api);
    await settled(api, resend, 5, { inquiry: 1 });
    expect(await stored(api, "inquiries")).toBe(6);
    expect(await sentToday(api)).toBe(5);
  });
});

describe("failed sends and the waiting summary (EMAIL_DAILY_LIMIT = 2)", () => {
  let api: Api;
  let resend: ResendStub;

  beforeAll(async () => {
    api = await startApi({ vars: { EMAIL_DAILY_LIMIT: 2, INQUIRY_EMAIL_HOURLY_LIMIT: 10 }, secrets: { RESEND_API_KEY: "re_test_key" } });
  });

  afterAll(async () => {
    await api?.close();
  });

  beforeEach(async () => {
    await api.harness.reset();
    resend = stubResend();
    await startOfHourWindow();
  });

  afterEach(() => {
    resend.restore();
  });

  it("logs a failed send, counts it against the budget and as waiting, and the next email carries it", async () => {
    resend.restore();
    resend = stubResend(403);
    const id = await sendInquiry(api);
    await settled(api, resend, 1, { inquiry: 1 });
    const logged = await waitForLog(api.harness, (message, level) => level === "error" && message.includes("Resend refused"));
    expect(logged).toBe(`Resend refused the email for inquiry ${id}: HTTP 403 (validation_error).`);
    expect(await sentToday(api)).toBe(1);

    resend.restore();
    resend = stubResend();
    await sendReport(api);
    await settled(api, resend, 1, {});
    expect(email(resend, 0).html).toContain("1 more waiting</strong> (not emailed): 1 contact message, since");
  });

  it("sends one summary a day from the cron while emails are waiting", async () => {
    await sendReport(api);
    await settled(api, resend, 1, {});
    await sendReport(api);
    await settled(api, resend, 2, {});
    await sendReport(api);
    await settled(api, resend, 2, { report: 1 });

    // Today's budget is used up, so the summary waits for the next day.
    await runCron(api);
    await settled(api, resend, 2, { report: 1 });

    await nextUtcDay(api);
    await runCron(api);
    await settled(api, resend, 3, {});
    const summary = email(resend, 2);
    expect(summary.subject).toBe("1 message waiting (not emailed)");
    expect(summary.from).toBe("ProtectedShare Reports <reports@protectedshare.me>");
    expect(summary.html).toContain("1 waiting</strong> (not emailed): 1 abuse report, since");

    // Nothing waiting: no email.
    await runCron(api);
    await settled(api, resend, 3, {});

    // Waiting again the same day (contact mail stopped at half, while reports still have room), but
    // the day's summary already went out.
    await sendInquiry(api);
    await settled(api, resend, 3, { inquiry: 1 });
    await runCron(api);
    await settled(api, resend, 3, { inquiry: 1 });
    expect(await sentToday(api)).toBe(1);
  });
});
