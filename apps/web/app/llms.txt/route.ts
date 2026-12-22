import { BLOG_POSTS } from "../../lib/blog";
import { SITE_URL } from "../../lib/seo";
import { FREE_TOOLS } from "../../lib/site-nav";
import { COMPARISONS } from "../vs/registry";

/**
 * /llms.txt (https://llmstxt.org): a plain-text guide to the site for language models. The free
 * tools, comparisons and blog posts come from the lists the nav, /vs and the blog use, so new pages
 * appear here without an edit. Prerendered at build time. Leave out pages that aren't indexed, such
 * as /links.
 */
export const dynamic = "force-static";

function item(label: string, path: string, note?: string): string {
  return `- [${label}](${SITE_URL}${path})${note ? `: ${note}` : ""}`;
}

export function GET() {
  const lines = [
    "# ProtectedShare",
    "",
    "> Encrypt a password, a .env file, a note or files in the browser, then share a link. The decryption key travels in the link fragment (#k=…), which browsers never send to a server. No account required. Free; open source under MIT.",
    "",
    "The public site is https://protectedshare.me. The source is https://github.com/KunalSiyag/protectedshare (MIT). Contact: admin@protectedshare.me.",
    "",
    "## Sharing tools",
    "",
    item("Secure note", "/notes", "encrypted text. The key goes in the link, or the note uses a separate password, or both. Burn after reading is optional. Expiry 1 hour, 1 day, 7 days, or a custom time up to 30 days."),
    item("EnvShare", "/secrets", "share a .env file or API keys. 1 to 100 reads, expiry up to 30 days. Deleted on the last read."),
    item("File drop", "/files", "encrypted files, up to 25 MB per drop, 1 to 100 downloads, expiry up to 30 days. File names are encrypted too."),
    item("Secret request", "/request", "ask someone to send you a secret. Their reply is encrypted to your public key (ECDH P-256); only your inbox link can open it. One reply."),
    item("Chat", "/chat", "invite-only encrypted rooms for people who already know each other, with disappearing messages and safety words. No public rooms or matching with strangers. Messages are purged when everyone leaves; each room has a Report abuse link."),
    item("Notepad", "/notepad", "encrypted markdown notes, local only or with ciphertext sync. Offline HTML export."),
    "",
    "## Free tools",
    "",
    "They run in the browser.",
    "",
    item("All free tools", "/tools"),
    ...FREE_TOOLS.map((tool) => item(tool.label, tool.href, tool.description)),
    "",
    "## How it works",
    "",
    "- AES-256-GCM in the browser. Keys come from HKDF-SHA256 over 32 random bytes (link key) or PBKDF2-SHA256 at 600,000 iterations (password), with a 16-byte random salt per item.",
    "- The server stores ciphertext, IV, salt, and SHA-256 of a read token derived from the key. It never receives the key, the password or the plaintext.",
    "- Expired rows are purged every 30 minutes; reads past expiry are refused.",
    "- Limits of the model: you trust the JavaScript the site serves; anyone with the full link can open the share; our hosts see IP addresses and request metadata, like any website: Vercel, which serves the web app, for page loads, and Cloudflare, which runs the API.",
    "",
    item("Security model", "/security", "the cryptography, what the server sees, and the threat model."),
    item("Privacy policy", "/privacy", "what is stored for each tool, for how long, and what our hosts can see."),
    "",
    "## Pricing",
    "",
    "Free to use at protectedshare.me. Free to self-host (Cloudflare Workers + D1 for the API; the web app on any Node host or the Docker image ghcr.io/kunalsiyag/protectedshare-web). Organizations can ask about a dedicated instance; no list price.",
    "",
    item("Pricing", "/pricing"),
    item("Self-host", "/self-host", "run the API on Cloudflare Workers with D1 and R2, and the web app from the container image or your own build."),
    "",
    "## Integrations",
    "",
    item("Integrations", "/integrations", "use ProtectedShare from Claude and other MCP clients."),
    item("Claude connector and MCP server", "/integrations/claude", "setup, the tools it offers, and where encryption happens."),
    "",
    "## Comparisons",
    "",
    item("All comparisons", "/vs"),
    ...COMPARISONS.map((entry) => item(`ProtectedShare vs ${entry.name}`, `/vs/${entry.slug}`, entry.summary)),
    "",
    "## Guides",
    "",
    item("Blog", "/blog"),
    ...BLOG_POSTS.map((post) => item(post.title, `/blog/${post.slug}`, post.description)),
    "",
    "## Optional",
    "",
    item("About", "/about", "what ProtectedShare is for and who maintains it."),
    item("Contact", "/contact", "bugs, security reports, abuse reports and dedicated instances."),
    item("Terms", "/terms"),
    "",
  ];

  return new Response(lines.join("\n"), {
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
}
