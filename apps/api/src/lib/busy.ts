/**
 * D1's free plan stops answering once a day's row reads or writes are used up, until 00:00 UTC.
 * Callers then get one plain message, and the client keeps what was typed.
 */
const DAILY_LIMIT_PATTERN = /exceeded D1's free tier daily|daily (row )?(read|write) limit|exceeded daily limit/i;
const DAY_MS = 24 * 60 * 60 * 1000;

export const SERVICE_BUSY = "SERVICE_BUSY";

/** A 503 when `error` is D1 refusing a query over a daily limit, otherwise null. */
export function busyResponse(error: unknown): Response | null {
  const message = error instanceof Error ? `${error.message} ${String(error.cause ?? "")}` : String(error);
  if (!DAILY_LIMIT_PATTERN.test(message)) return null;
  return Response.json(
    { error: "ProtectedShare is busy right now. Try again later.", code: SERVICE_BUSY },
    {
      status: 503,
      headers: { "Retry-After": String(Math.ceil((DAY_MS - (Date.now() % DAY_MS)) / 1000)), "Cache-Control": "no-store" },
    },
  );
}
