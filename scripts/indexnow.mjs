#!/usr/bin/env node
// IndexNow for protectedshare.me: after a production deploy, tell Bing (and the engines that share IndexNow: Yandex,
// Seznam, Naver, Yep) which pages changed, never the whole sitemap on every push.
//
// How it works: fetch the live sitemap and every page in it. A page counts when it answers 200, has no noindex (meta
// robots or X-Robots-Tag) and its canonical is itself. Hash what a reader sees (title, description, canonical, robots
// and the text of <main>) and compare with the hashes of the last accepted submission. New and changed pages, and
// pages that left the index since (dropped from the sitemap, now noindex, redirected or gone), go out in one POST; a
// page that left is sent once and then forgotten. The first run with no saved hashes sends every indexable page once.
//
// The key file must answer with the key before anything is sent: if Bing's first check of a new key finds no file,
// it can refuse that key for good (403 UserForbiddedToAccessSite), which is what happened to the key this replaced.
// A new key's first submissions get 403 SiteVerificationNotCompleted until Bing has fetched the file; --verify-retries
// tries again every five minutes.
//
//   node scripts/indexnow.mjs --dry-run                  # show what would be sent; sends nothing, saves nothing
//   node scripts/indexnow.mjs --state .indexnow-state.json --verify-retries 6
//
// Runs from .github/workflows/index-now.yml. Exits 1 when IndexNow didn't accept the URLs (the saved hashes stay as
// they were, so the next run offers the same URLs again), when the key file isn't live, or when the sitemap can't be read.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

export const INDEXNOW_KEY = "4844d966719a4a21ed6ac3d75e57983e";
export const SITE_URL = "https://protectedshare.me";
const ENDPOINT = "https://api.indexnow.org/indexnow";
const MAX_URLS = 10_000;
const FINGERPRINT_VERSION = 1;
const USER_AGENT = "protectedshare-indexnow/1.0 (+https://protectedshare.me/)";

export const keyLocation = (site = SITE_URL) => `${site.replace(/\/+$/, "")}/${INDEXNOW_KEY}.txt`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function sitemapUrls(xml) {
  return [...xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)]
    .map((m) => decode(m[1]))
    .filter((u) => !/\.(png|jpe?g|webp|avif|gif|svg)$/i.test(u));
}

const NAMED = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
// One pass, so "&amp;lt;" becomes "&lt;" and never "<".
export const decode = (s) =>
  s.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(nbsp|amp|lt|gt|quot|apos));/gi, (entity, hex, dec, name) =>
    hex ? String.fromCodePoint(parseInt(hex, 16)) : dec ? String.fromCodePoint(Number(dec)) : NAMED[name.toLowerCase()] ?? entity,
  );
const attr = (html, re) => decode(html.match(re)?.[1] ?? "").trim();
const robotsMeta = (html) => attr(html, /<meta\s+name="robots"\s+content="([^"]*)"/i);
const canonicalOf = (html) => attr(html, /<link\s+rel="canonical"\s+href="([^"]*)"/i);
const sameUrl = (a, b) => {
  try {
    return new URL(a).href === new URL(b).href;
  } catch {
    return false;
  }
};

/** Whether a fetched sitemap page may be submitted: 200, no noindex anywhere, and canonical to itself (or none). */
export function isIndexable(url, { status, robotsHeader = "", html = "" }) {
  if (status !== 200) return false;
  if (/\b(noindex|none)\b/i.test(`${robotsMeta(html)} ${robotsHeader}`)) return false;
  const canonical = canonicalOf(html);
  return !canonical || sameUrl(canonical, url);
}

/**
 * What a reader (and a crawler deciding whether to recrawl) sees. Scripts (the React Server Components payload among
 * them), styles, templates, markup and asset names are left out, so a rebuild that changes no words changes no hash.
 */
export function pageFingerprint(html) {
  const main = (html.match(/<main\b[^>]*>([\s\S]*)<\/main>/i)?.[1] ?? html)
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|template|noscript)\b[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<[^>]+>/g, " ");
  const text = decode(main).replace(/\s+/g, " ").trim();
  const title = attr(html, /<title[^>]*>([\s\S]*?)<\/title>/i);
  const description = attr(html, /<meta\s+name="description"\s+content="([^"]*)"/i);
  return createHash("sha256")
    .update(JSON.stringify([title, description, canonicalOf(html), robotsMeta(html), text]))
    .digest("hex")
    .slice(0, 32);
}

/** New or changed pages, then pages that were sent before and aren't indexable now (each goes out once). */
export function changedUrls(previous, current) {
  const changed = [];
  for (const [url, hash] of Object.entries(current)) if (previous[url] !== hash) changed.push(url);
  for (const url of Object.keys(previous)) if (!(url in current)) changed.push(url);
  return changed;
}

/**
 * One run. Returns the exit code: 0 when IndexNow accepted the changes or nothing changed, 1 otherwise. The options
 * past statePath exist for the tests.
 */
export async function run({
  site = SITE_URL,
  endpoint = ENDPOINT,
  statePath = ".indexnow-state.json",
  dryRun = false,
  verifyRetries = 0,
  verifyWaitMs = 5 * 60_000,
  keyChecks = 12,
  keyCheckWaitMs = 15_000,
  pageGapMs = 250,
  fetchImpl = fetch,
  log = (message) => console.log(`[indexnow] ${message}`),
} = {}) {
  site = site.replace(/\/+$/, "");
  const host = new URL(site).host;
  const keyUrl = keyLocation(site);

  /** One GET with no redirects followed. Network errors, 429 and 5xx are retried, then answer status 0 ("unknown"). */
  async function fetchPage(url, attempts = 3) {
    for (let i = 1; i <= attempts; i += 1) {
      try {
        const res = await fetchImpl(url, { headers: { "user-agent": USER_AGENT }, redirect: "manual", signal: AbortSignal.timeout(20_000) });
        if (res.status !== 429 && res.status < 500) {
          return { status: res.status, robotsHeader: res.headers.get("x-robots-tag") ?? "", html: res.status === 200 ? await res.text() : "" };
        }
      } catch {}
      if (i < attempts) await sleep(pageGapMs * 4 * i);
    }
    return { status: 0 };
  }

  /** The key file must answer with exactly the key, from the address Bing will fetch. Waits briefly for a new build. */
  async function keyFileIsLive() {
    for (let i = 1; i <= keyChecks; i += 1) {
      const res = await fetchPage(keyUrl, 1);
      if (res.status === 200 && res.html.trim() === INDEXNOW_KEY) return true;
      log(`key file not live yet (HTTP ${res.status}), check ${i} of ${keyChecks}`);
      if (i < keyChecks) await sleep(keyCheckWaitMs);
    }
    return false;
  }

  async function submit(urlList) {
    for (let attempt = 0; ; attempt += 1) {
      const res = await fetchImpl(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify({ host, key: INDEXNOW_KEY, keyLocation: keyUrl, urlList }),
        signal: AbortSignal.timeout(60_000),
      }).catch((error) => ({ status: 0, text: async () => String(error) }));
      const body = (await res.text()).slice(0, 300);
      if (res.status === 200 || res.status === 202) return { accepted: true, status: res.status, body };
      const verifying = res.status === 403 && body.includes("SiteVerificationNotCompleted");
      if (!verifying || attempt >= verifyRetries) return { accepted: false, status: res.status, body };
      log(`HTTP 403 SiteVerificationNotCompleted: Bing is still checking the key; try ${attempt + 2} of ${verifyRetries + 1} in ${Math.round(verifyWaitMs / 60_000)} min`);
      await sleep(verifyWaitMs);
    }
  }

  const saveState = (pages, fingerprint) =>
    writeFileSync(statePath, JSON.stringify({ updatedAt: new Date().toISOString(), fingerprint, pages }));

  const sitemap = await fetchPage(`${site}/sitemap.xml`);
  if (sitemap.status !== 200) {
    log(`could not read ${site}/sitemap.xml (HTTP ${sitemap.status}); nothing submitted`);
    return 1;
  }
  const urls = [...new Set(sitemapUrls(sitemap.html).filter((u) => new URL(u).host === host))];

  const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : {};
  const previous = state.pages ?? {};
  const firstRun = Object.keys(previous).length === 0;
  // Hashes from another fingerprint version all differ: take this run's as the baseline instead of resending every page.
  const rebaseline = !firstRun && state.fingerprint !== FINGERPRINT_VERSION;

  const current = {};
  const notIndexable = [];
  let unknown = 0;
  // One page at a time, a little apart: about 55 GETs, gentle on the host.
  for (const url of urls) {
    const page = await fetchPage(url);
    if (page.status === 0) {
      unknown += 1;
      // Not fetched this time: keep the old hash, so a blip is neither "changed" nor "left the index".
      if (url in previous) current[url] = previous[url];
    } else if (isIndexable(url, page)) {
      current[url] = pageFingerprint(page.html);
    } else {
      notIndexable.push(`${url}: HTTP ${page.status}${page.status === 200 ? ", noindex or canonical elsewhere" : ""}`);
    }
    await sleep(pageGapMs);
  }
  for (const url of Object.keys(previous)) if (!(url in current) && !urls.includes(url)) notIndexable.push(`${url}: left the sitemap`);

  const changed = (
    rebaseline
      ? [...Object.keys(current).filter((url) => !(url in previous)), ...Object.keys(previous).filter((url) => !(url in current))]
      : changedUrls(previous, current)
  ).slice(0, MAX_URLS);
  if (rebaseline) log(`fingerprint v${FINGERPRINT_VERSION}: new baseline; only pages new to or gone from the index count this run`);
  log(`${urls.length} sitemap URLs, ${Object.keys(current).length} indexable, ${unknown} not fetched, ${changed.length} ${firstRun ? "to send (first run: every indexable page)" : "new, changed or left the index"}`);
  for (const url of changed.slice(0, 60)) log(`  ${url}`);
  if (changed.length > 60) log(`  … and ${changed.length - 60} more`);
  for (const note of notIndexable) log(`  not indexable now: ${note}`);

  if (dryRun) {
    log("dry run: nothing submitted, state unchanged");
    return 0;
  }
  if (changed.length === 0) {
    saveState(current, FINGERPRINT_VERSION);
    log("nothing changed; nothing submitted");
    return 0;
  }
  if (!(await keyFileIsLive())) {
    log(`${keyUrl} does not answer with the key; nothing submitted, so Bing never checks a missing file`);
    return 1;
  }

  const result = await submit(changed);
  if (result.accepted) {
    saveState(current, FINGERPRINT_VERSION);
    log(`${endpoint} accepted ${changed.length} URLs (HTTP ${result.status})`);
    return 0;
  }
  // Keep the old hashes so the same URLs are offered again by the next run.
  if (!firstRun) saveState(previous, state.fingerprint);
  log(`IndexNow did not accept the URLs: HTTP ${result.status} ${result.body}`);
  return 1;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
  run({
    statePath: option("--state", ".indexnow-state.json"),
    dryRun: args.includes("--dry-run"),
    verifyRetries: Number(option("--verify-retries", "0")),
  }).then(
    (code) => process.exit(code),
    (error) => {
      console.log(`[indexnow] unexpected error: ${error?.stack ?? error}`);
      process.exit(1);
    },
  );
}
