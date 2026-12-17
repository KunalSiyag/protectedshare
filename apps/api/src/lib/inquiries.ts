import { notifyEmail, type Bindings } from "./env";

const HTML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => HTML_ESCAPES[char]);
}

/** Strips CR/LF so a value cannot inject headers when used in a subject line. */
export function singleLine(value: string): string {
  return value.replace(/[\r\n]+/g, " ").slice(0, 200);
}

/**
 * Largest contact-form body read: name, email and company (a few hundred characters) and a message
 * of up to 10,000 characters. Checked before the body is parsed.
 */
export const MAX_INQUIRY_BODY_BYTES = 16_000;

/** The longest email address SMTP allows (RFC 5321). */
const MAX_EMAIL_CHARS = 254;
/** Something@something.tld with no spaces: the same check the contact form runs before it sends. */
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function isValidEmail(value: string): boolean {
  return value.length <= MAX_EMAIL_CHARS && EMAIL_PATTERN.test(value);
}

export type Inquiry = { id: string; name: string; email: string; company: string; message: string };

/**
 * Emails a stored contact-form message to the operator through Resend. Never throws: a failed send
 * is logged with the inquiry id and Resend's status or error type, never the message itself, and the
 * message stays in D1 (inquiries) either way.
 */
export async function emailInquiry(env: Bindings, inquiry: Inquiry): Promise<void> {
  if (!env.RESEND_API_KEY) return;
  const { id, name, email, company, message } = inquiry;
  const html = `
    <h2>New Deal Inquiry</h2>
    <p><strong>Name:</strong> ${escapeHtml(name)}</p>
    <p><strong>Email:</strong> ${escapeHtml(email)}</p>
    <p><strong>Company:</strong> ${escapeHtml(company || "Not provided")}</p>
    <p><strong>Message:</strong></p>
    <blockquote style="background: #f4f4f5; border-left: 4px solid #3b82f6; padding: 10px; margin: 10px 0;">
      ${escapeHtml(message).replace(/\n/g, "<br>")}
    </blockquote>
    <hr />
    <p style="font-size: 11px; color: #71717a;">Stored in D1 with ID: <strong>${escapeHtml(id)}</strong></p>
  `;
  try {
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.RESEND_API_KEY}` },
      body: JSON.stringify({
        ...notifyEmail(env, "deals", "ProtectedShare Deals"),
        subject: `New Enterprise Deal Inquiry from ${singleLine(name)}`,
        html,
      }),
    });
    if (!response.ok) {
      const detail = (await response.json().catch(() => null)) as { name?: unknown } | null;
      const kind = typeof detail?.name === "string" ? detail.name.slice(0, 64) : "unknown";
      console.error(`Resend refused the email for inquiry ${id}: HTTP ${response.status} (${kind}).`);
    }
  } catch (error) {
    console.error(`Couldn't reach Resend to email inquiry ${id}:`, error instanceof Error ? error.name : "unknown error");
  }
}
